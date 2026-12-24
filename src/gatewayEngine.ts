import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CircuitBreaker, type CircuitBreakerOptions } from './core/circuitBreaker.ts';
import { TokenBucketRateLimiter } from './core/rateLimiter.ts';
import { SemanticResponseCache } from './core/semanticCache.ts';
import { UpstreamProviderPool, type UpstreamCallResult } from './providers/upstreamRouter.ts';
import { TelemetryStore } from './storage/telemetryStore.ts';
import type {
  GatewayRequest,
  GatewayResponse,
  ProviderSimulationConfig,
  TelemetryRecord,
} from './types.ts';

export class GatewayHttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly headers: Record<string, string>;
  public readonly telemetry: TelemetryRecord;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    telemetry: TelemetryRecord,
    headers: Record<string, string> = {}
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.telemetry = telemetry;
    this.headers = headers;
  }
}

export interface FluxGateEngineOptions {
  dbPath?: string;
  providers?: ProviderSimulationConfig[];
  circuitOptions?: CircuitBreakerOptions;
  similarityThreshold?: number;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
}

/**
 * FluxGate Core Pipeline:
 *  1. Tenant Policy Lookup & Token-Bucket Rate Limiter
 *  2. FinOps Daily Spend Budget Guardrail
 *  3. Two-Tier Response Cache (Exact SHA-256 -> 256-dim Cosine Semantic Match)
 *  4. Primary Circuit Breaker Check + Execution
 *  5. Automatic Failover to Secondary Provider on Primary Trip or Error
 *  6. SQLite WAL Telemetry Persistence + Live SSE Event Broadcast
 */
export class FluxGateEngine extends EventEmitter {
  public readonly store: TelemetryStore;
  public readonly rateLimiter: TokenBucketRateLimiter;
  public readonly cache: SemanticResponseCache;
  public readonly providers: UpstreamProviderPool;
  private readonly circuits = new Map<string, CircuitBreaker>();

  constructor(options?: FluxGateEngineOptions) {
    super();
    this.store = new TelemetryStore(options?.dbPath);
    this.rateLimiter = new TokenBucketRateLimiter();
    this.cache = new SemanticResponseCache({
      similarityThreshold: options?.similarityThreshold ?? 0.76,
      ttlMs: options?.cacheTtlMs ?? 15 * 60 * 1000,
      maxEntries: options?.cacheMaxEntries ?? 500,
    });
    this.providers = new UpstreamProviderPool(options?.providers);

    for (const p of this.providers.listProviders()) {
      this.circuits.set(p.id, new CircuitBreaker(p.id, options?.circuitOptions));
    }
  }

  public async processRequest(req: GatewayRequest): Promise<GatewayResponse> {
    const startedAt = performance.now();
    const requestId = `fg_${crypto.randomUUID().slice(0, 12)}`;
    const tenantId = (req.tenantId || 'acme-prod').trim();
    const prompt = (req.prompt || '').trim();
    const model = (req.model || 'gpt-4o').trim();
    const nowIso = new Date().toISOString();

    if (!prompt) {
      throw new Error('Field "prompt" must be a non-empty string.');
    }

    const policy = this.store.getTenant(tenantId);

    // Stage 1: Token-Bucket Rate Limiter
    const rl = this.rateLimiter.consume(tenantId, policy.requestsPerMinute, policy.burstCapacity);
    const rateHeaders: Record<string, string> = {
      'X-RateLimit-Limit': String(rl.limit),
      'X-RateLimit-Remaining': String(rl.remaining),
      'X-RateLimit-Reset-Ms': String(rl.resetMs),
    };

    if (!rl.allowed) {
      const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
      const rec: TelemetryRecord = {
        requestId,
        tenantId,
        promptPreview: prompt.slice(0, 80),
        provider: 'gateway-ratelimiter',
        outcome: 'RATE_LIMITED',
        cacheType: 'MISS',
        similarity: 0,
        failoverUsed: false,
        latencyMs,
        tokensUsed: 0,
        costUsd: 0,
        savedUsd: 0,
        statusCode: 429,
        createdAt: nowIso,
      };
      this.persistAndBroadcast(rec);
      throw new GatewayHttpError(
        429,
        'RATE_LIMITED',
        `Rate limit exceeded for tenant "${tenantId}". Retry after ${rl.retryAfterMs}ms.`,
        rec,
        {
          ...rateHeaders,
          'Retry-After': String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))),
        }
      );
    }

    // Stage 2: Two-Tier Cache Lookup (checked before budget block since cache hits cost $0!)
    if (!req.bypassCache) {
      const cacheLookup = this.cache.lookup(model, prompt);
      if (cacheLookup.hit && cacheLookup.payload) {
        const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
        const outcome =
          cacheLookup.type === 'EXACT' ? 'CACHE_HIT_EXACT' : 'CACHE_HIT_SEMANTIC';

        const rec: TelemetryRecord = {
          requestId,
          tenantId,
          promptPreview: prompt.slice(0, 80),
          provider: `cache (${cacheLookup.type.toLowerCase()})`,
          outcome,
          cacheType: cacheLookup.type,
          similarity: cacheLookup.similarity,
          failoverUsed: false,
          latencyMs,
          tokensUsed: cacheLookup.payload.tokensUsed,
          costUsd: 0,
          savedUsd: cacheLookup.payload.originalCostUsd,
          statusCode: 200,
          createdAt: nowIso,
        };
        this.persistAndBroadcast(rec);

        return {
          requestId,
          tenantId,
          provider: rec.provider,
          model,
          output: cacheLookup.payload.output,
          cache: {
            hit: true,
            type: cacheLookup.type,
            similarity: cacheLookup.similarity,
          },
          failoverUsed: false,
          latencyMs,
          tokensUsed: cacheLookup.payload.tokensUsed,
          costUsd: 0,
          savedUsd: cacheLookup.payload.originalCostUsd,
          outcome,
          rateLimit: {
            remaining: rl.remaining,
            limit: rl.limit,
            resetMs: rl.resetMs,
          },
          timestamp: nowIso,
        };
      }
    }

    // Stage 3: FinOps Daily Budget Guardrail
    const spentToday = this.store.getTenantDailySpend(tenantId);
    if (spentToday >= policy.dailyBudgetUsd) {
      const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
      const rec: TelemetryRecord = {
        requestId,
        tenantId,
        promptPreview: prompt.slice(0, 80),
        provider: 'gateway-finops-guard',
        outcome: 'BUDGET_EXCEEDED',
        cacheType: 'MISS',
        similarity: 0,
        failoverUsed: false,
        latencyMs,
        tokensUsed: 0,
        costUsd: 0,
        savedUsd: 0,
        statusCode: 402,
        createdAt: nowIso,
      };
      this.persistAndBroadcast(rec);
      throw new GatewayHttpError(
        402,
        'BUDGET_EXCEEDED',
        `Daily FinOps budget cap ($${policy.dailyBudgetUsd.toFixed(2)}) reached for tenant "${tenantId}" (spent $${spentToday.toFixed(4)}). Cached responses remain free.`,
        rec,
        rateHeaders
      );
    }

    // Stage 4: Upstream Execution with Circuit Breaker + Automatic Failover
    const primary = this.providers.getPrimary();
    const fallback = this.providers.getFallback();
    const primaryBreaker = this.circuits.get(primary.id)!;
    const fallbackBreaker = this.circuits.get(fallback.id)!;

    let upstreamResult: UpstreamCallResult | undefined;
    let failoverUsed = false;
    let primaryErrorMsg = '';

    const primaryPerm = primaryBreaker.acquirePermission();
    if (primaryPerm.allowed) {
      try {
        upstreamResult = await this.providers.invoke(primary.id, prompt, model);
        primaryBreaker.recordSuccess();
      } catch (err) {
        primaryErrorMsg = err instanceof Error ? err.message : String(err);
        primaryBreaker.recordFailure(primaryErrorMsg);
      }
    } else {
      primaryErrorMsg = primaryPerm.reason ?? 'Primary circuit open';
    }

    // Failover path if primary was skipped (circuit OPEN) or threw an error
    if (!upstreamResult) {
      const fallbackPerm = fallbackBreaker.acquirePermission();
      if (!fallbackPerm.allowed) {
        const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
        const rec: TelemetryRecord = {
          requestId,
          tenantId,
          promptPreview: prompt.slice(0, 80),
          provider: 'none-available',
          outcome: 'UPSTREAM_ERROR',
          cacheType: 'MISS',
          similarity: 0,
          failoverUsed: true,
          latencyMs,
          tokensUsed: 0,
          costUsd: 0,
          savedUsd: 0,
          statusCode: 503,
          createdAt: nowIso,
        };
        this.persistAndBroadcast(rec);
        throw new GatewayHttpError(
          503,
          'ALL_UPSTREAMS_UNAVAILABLE',
          `Primary failed (${primaryErrorMsg}) and Fallback circuit is ${fallbackPerm.state}.`,
          rec,
          rateHeaders
        );
      }

      try {
        upstreamResult = await this.providers.invoke(fallback.id, prompt, model);
        fallbackBreaker.recordSuccess();
        failoverUsed = true;
      } catch (fallbackErr) {
        const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        fallbackBreaker.recordFailure(fbMsg);
        const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
        const rec: TelemetryRecord = {
          requestId,
          tenantId,
          promptPreview: prompt.slice(0, 80),
          provider: fallback.id,
          outcome: 'UPSTREAM_ERROR',
          cacheType: 'MISS',
          similarity: 0,
          failoverUsed: true,
          latencyMs,
          tokensUsed: 0,
          costUsd: 0,
          savedUsd: 0,
          statusCode: 502,
          createdAt: nowIso,
        };
        this.persistAndBroadcast(rec);
        throw new GatewayHttpError(
          502,
          'UPSTREAM_FAILURE',
          `Both primary (${primaryErrorMsg}) and fallback (${fbMsg}) failed.`,
          rec,
          rateHeaders
        );
      }
    }

    // Populate semantic & exact cache on successful upstream completion
    this.cache.set(model, prompt, {
      output: upstreamResult.output,
      provider: upstreamResult.providerId,
      model,
      tokensUsed: upstreamResult.tokensUsed,
      originalCostUsd: upstreamResult.costUsd,
    });

    const totalLatencyMs = Math.round((performance.now() - startedAt) * 100) / 100;
    const outcome = failoverUsed ? 'SUCCESS_FALLBACK' : 'SUCCESS_PRIMARY';

    const rec: TelemetryRecord = {
      requestId,
      tenantId,
      promptPreview: prompt.slice(0, 80),
      provider: upstreamResult.providerId,
      outcome,
      cacheType: 'MISS',
      similarity: 0,
      failoverUsed,
      latencyMs: totalLatencyMs,
      tokensUsed: upstreamResult.tokensUsed,
      costUsd: upstreamResult.costUsd,
      savedUsd: 0,
      statusCode: 200,
      createdAt: nowIso,
    };
    this.persistAndBroadcast(rec);

    return {
      requestId,
      tenantId,
      provider: upstreamResult.providerId,
      model,
      output: upstreamResult.output,
      cache: {
        hit: false,
        type: 'MISS',
        similarity: 0,
      },
      failoverUsed,
      latencyMs: totalLatencyMs,
      tokensUsed: upstreamResult.tokensUsed,
      costUsd: upstreamResult.costUsd,
      savedUsd: 0,
      outcome,
      rateLimit: {
        remaining: rl.remaining,
        limit: rl.limit,
        resetMs: rl.resetMs,
      },
      timestamp: nowIso,
    };
  }

  private persistAndBroadcast(rec: TelemetryRecord): void {
    this.store.recordRequest(rec);
    this.emit('telemetry', {
      record: rec,
      state: this.getControlPlaneSnapshot(),
    });
  }

  public getControlPlaneSnapshot() {
    const tenants = this.store.listTenants().map((t) => ({
      ...t,
      bucket: this.rateLimiter.inspect(t.tenantId, t.burstCapacity, t.requestsPerMinute),
    }));

    return {
      metrics: this.store.getMetricsSummary(),
      cache: this.cache.stats(),
      circuits: Array.from(this.circuits.values()).map((c) => c.snapshot()),
      providers: this.providers.listProviders(),
      tenants,
    };
  }

  public resetAllState(): void {
    this.store.clearLogs();
    this.store.resetTenantsToDefaults();
    this.cache.clear();
    this.rateLimiter.resetAll();
    for (const c of this.circuits.values()) {
      c.reset();
    }
    for (const p of this.providers.listProviders()) {
      this.providers.updateProvider(p.id, { forcedOutage: false, failureRate: 0 });
    }
    this.emit('reset', this.getControlPlaneSnapshot());
  }

  public resetCircuits(): void {
    for (const c of this.circuits.values()) {
      c.reset();
    }
    this.emit('reset', this.getControlPlaneSnapshot());
  }

  public close(): void {
    this.store.close();
  }
}
