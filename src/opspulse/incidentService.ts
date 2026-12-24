import crypto from 'node:crypto';
import type { FluxGateEngine } from '../gatewayEngine.ts';
import type {
  IncidentAiAnalysis,
  IncidentRecord,
  IncidentSeverity,
  IncidentStatus,
} from '../types.ts';

const SRE_TRIAGE_SYSTEM_INSTRUCTION = `You are a Principal Site Reliability Engineer (SRE) at an enterprise B2B SaaS platform.
Analyze the incoming production error signal, stack trace, or customer incident report and respond ONLY with a valid JSON object matching this exact schema:
{
  "severity": "SEV-1" | "SEV-2" | "SEV-3",
  "category": "Short 2-5 word technical failure domain",
  "executiveSummary": "Concise 1-2 sentence technical summary of impact",
  "probableRootCause": "Detailed engineering root-cause hypothesis",
  "remediationRunbook": ["3 to 4 concrete CLI, kubectl, SQL, or code mitigation steps"],
  "customerStatusUpdate": "Polite, transparent status-page message safe for external enterprise customers",
  "confidencePct": 85
}
Do not wrap the JSON in markdown fences.`;

const POSTMORTEM_SYSTEM_INSTRUCTION = `You are a Principal SRE writing an internal Blameless Postmortem & Engineering Action Plan.
Write a crisp, high-signal executive postmortem with sections:
1. Impact & Timeline Summary
2. Root Cause & Contributing Factors
3. Preventive Engineering Action Items (with P0/P1 priority tags)
Keep it concise and actionable.`;

export interface CreateIncidentInput {
  title?: string;
  service: string;
  departmentTenant?: string;
  reporter?: string;
  rawSignal: string;
  bypassCache?: boolean;
}

function parseAiTriageJson(rawOutput: string, fallbackSignal: string): IncidentAiAnalysis {
  const cleaned = rawOutput
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as Partial<IncidentAiAnalysis>;
    const sev: IncidentSeverity =
      parsed.severity === 'SEV-1' || parsed.severity === 'SEV-2' || parsed.severity === 'SEV-3'
        ? parsed.severity
        : 'SEV-2';

    return {
      severity: sev,
      category: String(parsed.category || 'Production Service Incident'),
      executiveSummary: String(
        parsed.executiveSummary || `Automated triage analysis for ${fallbackSignal.slice(0, 90)}`
      ),
      probableRootCause: String(
        parsed.probableRootCause || 'Upstream service degradation or resource exhaustion.'
      ),
      remediationRunbook:
        Array.isArray(parsed.remediationRunbook) && parsed.remediationRunbook.length > 0
          ? parsed.remediationRunbook.map(String)
          : ['Check recent deployment diff and service health metrics', 'Evaluate rollback readiness'],
      customerStatusUpdate: String(
        parsed.customerStatusUpdate ||
          'Our engineering team is actively mitigating elevated error rates on this service.'
      ),
      confidencePct: Math.max(50, Math.min(99, Number(parsed.confidencePct || 88))),
    };
  } catch {
    return {
      severity: 'SEV-2',
      category: 'AI Triage Analysis',
      executiveSummary: cleaned.slice(0, 220) || 'Incident analyzed via FluxGate.',
      probableRootCause: 'See executive summary for model diagnostics.',
      remediationRunbook: [
        'Inspect service logs and correlation IDs across affected pods',
        'Verify upstream dependency latency and circuit breaker metrics',
      ],
      customerStatusUpdate:
        'We have identified the issue affecting requests and are deploying a mitigation.',
      confidencePct: 80,
    };
  }
}

export class OpsPulseService {
  private readonly engine: FluxGateEngine;

  constructor(engine: FluxGateEngine) {
    this.engine = engine;
    this.initSchema();
  }

  private initSchema(): void {
    this.engine.store.db.exec(`
      CREATE TABLE IF NOT EXISTS incidents (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        service TEXT NOT NULL,
        department_tenant TEXT NOT NULL,
        reporter TEXT NOT NULL,
        raw_signal TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        analysis_json TEXT NOT NULL,
        gateway_meta_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_incidents_created ON incidents(created_at DESC);
    `);
  }

  public async createAndTriageIncident(input: CreateIncidentInput): Promise<IncidentRecord> {
    const service = (input.service || 'payments-api').trim();
    const rawSignal = (input.rawSignal || '').trim();
    if (!rawSignal) {
      throw new Error('Incident signal / error log cannot be empty.');
    }

    const departmentTenant = (input.departmentTenant || 'sre-oncall').trim();
    const reporter = (input.reporter || 'oncall-bot@company.io').trim();

    // Route AI Triage strictly through FluxGate so Rate Limiting, Semantic Cache,
    // FinOps Daily Budget Guardrails, and Gemini 2.5 Flash -> Flash-Lite Failover apply!
    // Note: prompt holds ONLY the semantic incident content so vector similarity isn't polluted by instructions.
    const semanticPrompt = `[${service}] ${rawSignal}`;

    const gwRes = await this.engine.processRequest({
      tenantId: departmentTenant,
      prompt: semanticPrompt,
      systemInstruction: SRE_TRIAGE_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      model: 'gemini-3.5-flash',
      bypassCache: Boolean(input.bypassCache),
    });

    const analysis = parseAiTriageJson(gwRes.output, rawSignal);
    const nowIso = new Date().toISOString();
    const shortNum = Math.floor(1000 + Math.random() * 9000);
    const id = `INC-${shortNum}-${crypto.randomUUID().slice(0, 4)}`;

    const derivedTitle =
      input.title && input.title.trim().length > 0
        ? input.title.trim()
        : `${analysis.category} (${service})`;

    const record: IncidentRecord = {
      id,
      title: derivedTitle,
      service,
      departmentTenant,
      reporter,
      rawSignal,
      severity: analysis.severity,
      status: 'OPEN',
      analysis,
      gatewayMeta: {
        requestId: gwRes.requestId,
        provider: gwRes.provider,
        liveMode: gwRes.liveMode,
        cacheType: gwRes.cache.type,
        similarity: gwRes.cache.similarity,
        failoverUsed: gwRes.failoverUsed,
        latencyMs: gwRes.latencyMs,
        tokensUsed: gwRes.tokensUsed,
        costUsd: gwRes.costUsd,
        savedUsd: gwRes.savedUsd,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.engine.store.db
      .prepare(
        `INSERT INTO incidents (
          id, title, service, department_tenant, reporter, raw_signal,
          severity, status, analysis_json, gateway_meta_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.title,
        record.service,
        record.departmentTenant,
        record.reporter,
        record.rawSignal,
        record.severity,
        record.status,
        JSON.stringify(record.analysis),
        JSON.stringify(record.gatewayMeta),
        record.createdAt,
        record.updatedAt
      );

    return record;
  }

  public listIncidents(limit = 50): IncidentRecord[] {
    const rows = this.engine.store.db
      .prepare('SELECT * FROM incidents ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRow(r));
  }

  public getIncident(id: string): IncidentRecord | undefined {
    const row = this.engine.store.db
      .prepare('SELECT * FROM incidents WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  public updateIncidentStatus(id: string, status: IncidentStatus): IncidentRecord {
    const valid: IncidentStatus[] = ['OPEN', 'MITIGATED', 'RESOLVED'];
    if (!valid.includes(status)) {
      throw new Error(`Invalid status: ${status}`);
    }
    const existing = this.getIncident(id);
    if (!existing) {
      throw new Error(`Incident ${id} not found`);
    }
    const nowIso = new Date().toISOString();
    this.engine.store.db
      .prepare('UPDATE incidents SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, nowIso, id);

    return {
      ...existing,
      status,
      updatedAt: nowIso,
    };
  }

  public async generatePostmortem(
    id: string,
    tenantId = 'sre-oncall'
  ): Promise<{
    incidentId: string;
    markdown: string;
    gatewayMeta: IncidentRecord['gatewayMeta'];
  }> {
    const inc = this.getIncident(id);
    if (!inc) {
      throw new Error(`Incident ${id} not found`);
    }

    const prompt = `Incident ${inc.id} (${inc.severity}) on service ${inc.service}.
Signal: ${inc.rawSignal}
Identified Root Cause: ${inc.analysis.probableRootCause}
Current Status: ${inc.status}`;

    const gwRes = await this.engine.processRequest({
      tenantId,
      prompt,
      systemInstruction: POSTMORTEM_SYSTEM_INSTRUCTION,
      responseMimeType: 'text/plain',
      model: 'gemini-3.5-flash',
    });

    return {
      incidentId: inc.id,
      markdown: gwRes.output,
      gatewayMeta: {
        requestId: gwRes.requestId,
        provider: gwRes.provider,
        liveMode: gwRes.liveMode,
        cacheType: gwRes.cache.type,
        similarity: gwRes.cache.similarity,
        failoverUsed: gwRes.failoverUsed,
        latencyMs: gwRes.latencyMs,
        tokensUsed: gwRes.tokensUsed,
        costUsd: gwRes.costUsd,
        savedUsd: gwRes.savedUsd,
      },
    };
  }

  public clearIncidents(): void {
    this.engine.store.db.exec('DELETE FROM incidents');
  }

  private mapRow(r: Record<string, unknown>): IncidentRecord {
    return {
      id: String(r.id),
      title: String(r.title),
      service: String(r.service),
      departmentTenant: String(r.department_tenant),
      reporter: String(r.reporter),
      rawSignal: String(r.raw_signal),
      severity: r.severity as IncidentSeverity,
      status: r.status as IncidentStatus,
      analysis: JSON.parse(String(r.analysis_json)) as IncidentAiAnalysis,
      gatewayMeta: JSON.parse(String(r.gateway_meta_json)) as IncidentRecord['gatewayMeta'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}
