import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TelemetryRecord, TenantPolicy } from '../types.ts';

export interface MetricsSummary {
  totalRequests: number;
  liveRequests: number;
  exactCacheHits: number;
  semanticCacheHits: number;
  cacheHitRatePct: number;
  failoversTriggered: number;
  rateLimitedCount: number;
  budgetBlockedCount: number;
  upstreamErrorsCount: number;
  totalCostUsd: number;
  totalSavedUsd: number;
  savingsPct: number;
  latency: {
    avgMs: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    cachedAvgMs: number;
    upstreamAvgMs: number;
  };
}

const DEFAULT_TENANTS: TenantPolicy[] = [
  {
    tenantId: 'sre-oncall',
    name: 'OpsPulse · SRE On-Call Production',
    requestsPerMinute: 60,
    burstCapacity: 15,
    dailyBudgetUsd: 2.5,
  },
  {
    tenantId: 'customer-support',
    name: 'OpsPulse · Tier-1 Support Desk',
    requestsPerMinute: 40,
    burstCapacity: 10,
    dailyBudgetUsd: 1.0,
  },
  {
    tenantId: 'acme-prod',
    name: 'Acme SaaS Production API',
    requestsPerMinute: 60,
    burstCapacity: 15,
    dailyBudgetUsd: 2.5,
  },
  {
    tenantId: 'startup-free',
    name: 'Free Tier Sandbox / Webhook Bot',
    requestsPerMinute: 18,
    burstCapacity: 5,
    dailyBudgetUsd: 0.25,
  },
  {
    tenantId: 'analytics-batch',
    name: 'Internal Analytics Worker',
    requestsPerMinute: 120,
    burstCapacity: 30,
    dailyBudgetUsd: 5.0,
  },
];

export class TelemetryStore {
  public readonly db: DatabaseSync;

  constructor(dbPath = path.resolve(process.cwd(), 'data', 'fluxgate.db')) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS tenants (
        tenant_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        requests_per_minute INTEGER NOT NULL,
        burst_capacity INTEGER NOT NULL,
        daily_budget_usd REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_logs (
        request_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        prompt_preview TEXT NOT NULL,
        provider TEXT NOT NULL,
        live_mode INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        cache_type TEXT NOT NULL,
        similarity REAL NOT NULL,
        failover_used INTEGER NOT NULL,
        latency_ms REAL NOT NULL,
        tokens_used INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        saved_usd REAL NOT NULL,
        status_code INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_created_at ON request_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_tenant_created ON request_logs(tenant_id, created_at);
    `);

    // Safe migration if older request_logs table existed without live_mode
    const cols = this.db.prepare("PRAGMA table_info('request_logs')").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'live_mode')) {
      this.db.exec('ALTER TABLE request_logs ADD COLUMN live_mode INTEGER NOT NULL DEFAULT 0');
    }

    // Ensure all default enterprise tenants exist
    const insertIgnore = this.db.prepare(`
      INSERT OR IGNORE INTO tenants (tenant_id, name, requests_per_minute, burst_capacity, daily_budget_usd)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const t of DEFAULT_TENANTS) {
      insertIgnore.run(t.tenantId, t.name, t.requestsPerMinute, t.burstCapacity, t.dailyBudgetUsd);
    }
  }

  public getTenant(tenantId: string): TenantPolicy {
    const row = this.db
      .prepare(
        `SELECT tenant_id, name, requests_per_minute, burst_capacity, daily_budget_usd
         FROM tenants WHERE tenant_id = ?`
      )
      .get(tenantId) as
      | {
          tenant_id: string;
          name: string;
          requests_per_minute: number;
          burst_capacity: number;
          daily_budget_usd: number;
        }
      | undefined;

    if (row) {
      return {
        tenantId: row.tenant_id,
        name: row.name,
        requestsPerMinute: row.requests_per_minute,
        burstCapacity: row.burst_capacity,
        dailyBudgetUsd: row.daily_budget_usd,
      };
    }

    const fallback: TenantPolicy = {
      tenantId,
      name: `Tenant (${tenantId})`,
      requestsPerMinute: 30,
      burstCapacity: 8,
      dailyBudgetUsd: 1.0,
    };
    this.upsertTenant(fallback);
    return fallback;
  }

  public listTenants(): Array<TenantPolicy & { spentTodayUsd: number }> {
    const rows = this.db
      .prepare(
        `SELECT tenant_id, name, requests_per_minute, burst_capacity, daily_budget_usd
         FROM tenants ORDER BY tenant_id ASC`
      )
      .all() as Array<{
      tenant_id: string;
      name: string;
      requests_per_minute: number;
      burst_capacity: number;
      daily_budget_usd: number;
    }>;

    return rows.map((r) => ({
      tenantId: r.tenant_id,
      name: r.name,
      requestsPerMinute: r.requests_per_minute,
      burstCapacity: r.burst_capacity,
      dailyBudgetUsd: r.daily_budget_usd,
      spentTodayUsd: this.getTenantDailySpend(r.tenant_id),
    }));
  }

  public upsertTenant(policy: TenantPolicy): void {
    this.db
      .prepare(
        `INSERT INTO tenants (tenant_id, name, requests_per_minute, burst_capacity, daily_budget_usd)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET
           name = excluded.name,
           requests_per_minute = excluded.requests_per_minute,
           burst_capacity = excluded.burst_capacity,
           daily_budget_usd = excluded.daily_budget_usd`
      )
      .run(
        policy.tenantId,
        policy.name,
        Math.max(1, Math.round(policy.requestsPerMinute)),
        Math.max(1, Math.round(policy.burstCapacity)),
        Math.max(0.0001, policy.dailyBudgetUsd)
      );
  }

  public getTenantDailySpend(tenantId: string): number {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS spent
         FROM request_logs
         WHERE tenant_id = ? AND created_at >= ?`
      )
      .get(tenantId, startOfDay.toISOString()) as { spent: number };
    return Math.round((row?.spent ?? 0) * 1_000_000) / 1_000_000;
  }

  public recordRequest(rec: TelemetryRecord): void {
    this.db
      .prepare(
        `INSERT INTO request_logs (
          request_id, tenant_id, prompt_preview, provider, live_mode, outcome, cache_type,
          similarity, failover_used, latency_ms, tokens_used, cost_usd, saved_usd,
          status_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.requestId,
        rec.tenantId,
        rec.promptPreview,
        rec.provider,
        rec.liveMode ? 1 : 0,
        rec.outcome,
        rec.cacheType,
        rec.similarity,
        rec.failoverUsed ? 1 : 0,
        rec.latencyMs,
        rec.tokensUsed,
        rec.costUsd,
        rec.savedUsd,
        rec.statusCode,
        rec.createdAt
      );
  }

  public getRecentLogs(limit = 40): TelemetryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM request_logs
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      requestId: String(r.request_id),
      tenantId: String(r.tenant_id),
      promptPreview: String(r.prompt_preview),
      provider: String(r.provider),
      liveMode: Number(r.live_mode ?? 0) === 1,
      outcome: r.outcome as TelemetryRecord['outcome'],
      cacheType: r.cache_type as TelemetryRecord['cacheType'],
      similarity: Number(r.similarity),
      failoverUsed: Number(r.failover_used) === 1,
      latencyMs: Number(r.latency_ms),
      tokensUsed: Number(r.tokens_used),
      costUsd: Number(r.cost_usd),
      savedUsd: Number(r.saved_usd),
      statusCode: Number(r.status_code),
      createdAt: String(r.created_at),
    }));
  }

  public getMetricsSummary(): MetricsSummary {
    const agg = this.db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN live_mode = 1 THEN 1 ELSE 0 END) AS live_requests,
          SUM(CASE WHEN cache_type = 'EXACT' THEN 1 ELSE 0 END) AS exact_hits,
          SUM(CASE WHEN cache_type = 'SEMANTIC' THEN 1 ELSE 0 END) AS semantic_hits,
          SUM(CASE WHEN failover_used = 1 THEN 1 ELSE 0 END) AS failovers,
          SUM(CASE WHEN outcome = 'RATE_LIMITED' THEN 1 ELSE 0 END) AS rate_limited,
          SUM(CASE WHEN outcome = 'BUDGET_EXCEEDED' THEN 1 ELSE 0 END) AS budget_blocked,
          SUM(CASE WHEN outcome = 'UPSTREAM_ERROR' THEN 1 ELSE 0 END) AS upstream_errors,
          COALESCE(SUM(cost_usd), 0) AS total_cost,
          COALESCE(SUM(saved_usd), 0) AS total_saved,
          COALESCE(AVG(latency_ms), 0) AS avg_latency,
          COALESCE(AVG(CASE WHEN cache_type != 'MISS' THEN latency_ms END), 0) AS cached_avg_latency,
          COALESCE(AVG(CASE WHEN outcome IN ('SUCCESS_PRIMARY', 'SUCCESS_FALLBACK') THEN latency_ms END), 0) AS upstream_avg_latency
        FROM request_logs`
      )
      .get() as Record<string, number>;

    const latencies = (
      this.db
        .prepare('SELECT latency_ms FROM request_logs ORDER BY latency_ms ASC')
        .all() as Array<{ latency_ms: number }>
    ).map((r) => Number(r.latency_ms));

    const percentile = (p: number): number => {
      if (latencies.length === 0) return 0;
      const idx = Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length));
      return Math.round(latencies[idx] * 10) / 10;
    };

    const total = Number(agg.total ?? 0);
    const exactHits = Number(agg.exact_hits ?? 0);
    const semanticHits = Number(agg.semantic_hits ?? 0);
    const totalCost = Number(agg.total_cost ?? 0);
    const totalSaved = Number(agg.total_saved ?? 0);
    const potentialSpend = totalCost + totalSaved;

    const eligible = total - Number(agg.rate_limited ?? 0) - Number(agg.budget_blocked ?? 0);
    const cacheHitRatePct =
      eligible <= 0 ? 0 : Math.round(((exactHits + semanticHits) / eligible) * 1000) / 10;

    return {
      totalRequests: total,
      liveRequests: Number(agg.live_requests ?? 0),
      exactCacheHits: exactHits,
      semanticCacheHits: semanticHits,
      cacheHitRatePct,
      failoversTriggered: Number(agg.failovers ?? 0),
      rateLimitedCount: Number(agg.rate_limited ?? 0),
      budgetBlockedCount: Number(agg.budget_blocked ?? 0),
      upstreamErrorsCount: Number(agg.upstream_errors ?? 0),
      totalCostUsd: Math.round(totalCost * 10_000) / 10_000,
      totalSavedUsd: Math.round(totalSaved * 10_000) / 10_000,
      savingsPct: potentialSpend <= 0 ? 0 : Math.round((totalSaved / potentialSpend) * 1000) / 10,
      latency: {
        avgMs: Math.round(Number(agg.avg_latency ?? 0) * 10) / 10,
        p50Ms: percentile(50),
        p95Ms: percentile(95),
        p99Ms: percentile(99),
        cachedAvgMs: Math.round(Number(agg.cached_avg_latency ?? 0) * 10) / 10,
        upstreamAvgMs: Math.round(Number(agg.upstream_avg_latency ?? 0) * 10) / 10,
      },
    };
  }

  public clearLogs(): void {
    this.db.exec('DELETE FROM request_logs');
  }

  public resetTenantsToDefaults(): void {
    this.db.exec('DELETE FROM tenants');
    for (const t of DEFAULT_TENANTS) {
      this.upsertTenant(t);
    }
  }

  public close(): void {
    this.db.close();
  }
}
