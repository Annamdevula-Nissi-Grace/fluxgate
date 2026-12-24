import { getConfiguredGeminiKey } from '../envLoader.ts';
import type { ProviderSimulationConfig } from '../types.ts';

export interface UpstreamCallOptions {
  systemInstruction?: string;
  responseMimeType?: 'text/plain' | 'application/json';
  model?: string;
}

export interface UpstreamCallResult {
  providerId: string;
  providerName: string;
  resolvedModel: string;
  liveMode: boolean;
  output: string;
  tokensUsed: number;
  costUsd: number;
  latencyMs: number;
}

const KNOWLEDGE_RESPONSES: Array<{ keywords: string[]; answer: string }> = [
  {
    keywords: ['password', 'reset', 'login', 'account', 'credentials'],
    answer:
      'To reset your account password: 1) Navigate to Settings -> Security, 2) Click "Send Verification Link", 3) Confirm the one-time token sent to your verified email, and 4) Set a new 12+ character passphrase. Active sessions rotate automatically.',
  },
  {
    keywords: ['rate', 'limit', 'bucket', 'throttle', '429'],
    answer:
      'Token-Bucket rate limiting refills tokens continuously at rate R up to burst capacity B. Short traffic spikes succeed immediately while sustained abusive bursts receive HTTP 429 with exact Retry-After headers.',
  },
  {
    keywords: ['circuit', 'breaker', 'failover', 'outage', 'resilience'],
    answer:
      'A 3-state Circuit Breaker transitions CLOSED -> OPEN when rolling failures reach threshold, failing fast to a healthy fallback provider. After cooldown it enters HALF_OPEN to test recovery with a single probe before closing.',
  },
  {
    keywords: ['kubernetes', 'cost', 'cloud', 'finops', 'aws', 'gcp', 'spend'],
    answer:
      'Cloud FinOps optimization checklist: right-size pod CPU/memory requests against p95 utilization, enable cluster autoscaler scale-to-zero on preview namespaces, and cache repetitive external LLM/API calls at the gateway layer.',
  },
  {
    keywords: ['sql', 'index', 'postgres', 'query', 'slow', 'latency', 'connection'],
    answer:
      'To fix Postgres connection & high p99 SQL latency: inspect pg_stat_activity for idle-in-transaction leaks, route traffic through PgBouncer transaction pooling, and add composite B-tree indexes matching hot WHERE + ORDER BY predicates.',
  },
];

function synthesizeSimulatedResponse(
  prompt: string,
  providerName: string,
  model: string,
  responseMimeType?: string
): string {
  const lower = prompt.toLowerCase();

  if (responseMimeType === 'application/json') {
    const isPayment = lower.includes('stripe') || lower.includes('checkout') || lower.includes('504') || lower.includes('payment');
    const isDb = lower.includes('postgres') || lower.includes('connection') || lower.includes('sql') || lower.includes('pool');
    const isOom = lower.includes('oom') || lower.includes('137') || lower.includes('memory') || lower.includes('kubernetes');

    const payload = isPayment
      ? {
          severity: 'SEV-1',
          category: 'External Payment Gateway Timeout',
          executiveSummary: 'Checkout webhook & charge confirmation experiencing upstream 504 timeouts causing delayed order fulfillment.',
          probableRootCause: 'Synchronous webhook handler blocking event loop while awaiting downstream ledger lock without idempotency queue.',
          remediationRunbook: [
            'kubectl rollout status deployment/payments-api -n prod',
            'Enable async webhook ACK + enqueue events into dead-letter durable queue',
            'Replay failed Stripe events via: stripe events resend --since 15m --live'
          ],
          customerStatusUpdate: 'We are currently mitigating elevated checkout confirmation delays. Card charges are protected by idempotency keys and no duplicate charges have occurred.',
          confidencePct: 91
        }
      : isDb
      ? {
          severity: 'SEV-1',
          category: 'Database Connection Pool Exhaustion',
          executiveSummary: 'Primary Postgres cluster rejected new client sessions (FATAL: remaining connection slots are reserved).',
          probableRootCause: 'Connection leak from unclosed transactions during traffic spike combined with direct pod-to-Postgres connections bypassing PgBouncer.',
          remediationRunbook: [
            "SELECT pid, state, query_start FROM pg_stat_activity WHERE state = 'idle in transaction';",
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction' AND query_start < now() - interval '2 minutes';",
            'Switch service DATABASE_URL to PgBouncer port 6432 (transaction pooling mode)'
          ],
          customerStatusUpdate: 'Our engineering team identified database connection saturation affecting API reads and is actively draining stalled sessions to restore normal latency.',
          confidencePct: 94
        }
      : isOom
      ? {
          severity: 'SEV-2',
          category: 'Kubernetes Container OOMKilled (Exit 137)',
          executiveSummary: 'Worker pods restarting in CrashLoopBackOff after exceeding cgroup memory limits under batch payload ingestion.',
          probableRootCause: 'Unbounded in-memory JSON buffering instead of streaming parser when processing large multi-MB tenant exports.',
          remediationRunbook: [
            'kubectl describe pod -l app=ingestion-worker -n prod | grep -A 6 Last',
            'Temporarily raise memory limit from 512Mi to 1Gi via Helm values override',
            'Deploy streaming NDJSON transform and set NODE_OPTIONS="--max-old-space-size=768"'
          ],
          customerStatusUpdate: 'Background report exports are experiencing brief queuing delays while we scale worker memory capacity.',
          confidencePct: 89
        }
      : {
          severity: 'SEV-2',
          category: 'Application Service Degradation',
          executiveSummary: `Automated triage for signal: ${prompt.slice(0, 110)}`,
          probableRootCause: 'Downstream dependency latency spike or recent configuration rollout mismatch.',
          remediationRunbook: [
            'Inspect recent deployments and error-rate delta over the last 15 minutes',
            'Verify upstream circuit breaker and dependency health endpoints',
            'Roll back latest release artifact if p95 error rate exceeds 2% SLO'
          ],
          customerStatusUpdate: 'We are investigating reports of intermittent errors in this service and applying targeted mitigations.',
          confidencePct: 84
        };

    return JSON.stringify(payload);
  }

  for (const item of KNOWLEDGE_RESPONSES) {
    if (item.keywords.some((kw) => lower.includes(kw))) {
      return `[Simulated ${providerName} · ${model}] ${item.answer}`;
    }
  }
  const snippet = prompt.trim().slice(0, 90);
  return `[Simulated ${providerName} · ${model}] Processed "${snippet}". Connect your GEMINI_API_KEY in the top bar for live real-time Google Gemini 2.5 responses.`;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class UpstreamProviderPool {
  private readonly providers = new Map<string, ProviderSimulationConfig>();

  constructor(initialProviders?: ProviderSimulationConfig[]) {
    const defaults: ProviderSimulationConfig[] = initialProviders ?? [
      {
        id: 'gemini-primary',
        name: 'Google Gemini 3.5 Flash (Primary)',
        role: 'primary',
        geminiModel: 'gemini-3.5-flash',
        baseLatencyMs: 380,
        jitterMs: 140,
        failureRate: 0.0,
        forcedOutage: false,
        costPer1kTokensUsd: 0.005,
      },
      {
        id: 'gemini-fallback',
        name: 'Google Gemini 3.5 Flash-Lite (Failover)',
        role: 'fallback',
        geminiModel: 'gemini-3.5-flash-lite',
        baseLatencyMs: 260,
        jitterMs: 90,
        failureRate: 0.0,
        forcedOutage: false,
        costPer1kTokensUsd: 0.0025,
      },
    ];

    for (const p of defaults) {
      this.providers.set(p.id, { ...p });
    }
  }

  public listProviders(): ProviderSimulationConfig[] {
    return Array.from(this.providers.values()).map((p) => ({
      ...p,
      apiKey: p.apiKey ? '***configured***' : undefined,
    }));
  }

  public getPrimary(): ProviderSimulationConfig {
    for (const p of this.providers.values()) {
      if (p.role === 'primary') return p;
    }
    throw new Error('No primary provider configured');
  }

  public getFallback(): ProviderSimulationConfig {
    for (const p of this.providers.values()) {
      if (p.role === 'fallback') return p;
    }
    throw new Error('No fallback provider configured');
  }

  public updateProvider(
    id: string,
    patch: Partial<
      Pick<
        ProviderSimulationConfig,
        | 'baseLatencyMs'
        | 'jitterMs'
        | 'failureRate'
        | 'forcedOutage'
        | 'costPer1kTokensUsd'
        | 'upstreamUrl'
        | 'apiKey'
        | 'geminiModel'
      >
    >
  ): ProviderSimulationConfig {
    const existing = this.providers.get(id);
    if (!existing) {
      throw new Error(`Unknown provider: ${id}`);
    }
    if (patch.baseLatencyMs !== undefined) {
      existing.baseLatencyMs = Math.max(0, Math.min(5000, patch.baseLatencyMs));
    }
    if (patch.jitterMs !== undefined) {
      existing.jitterMs = Math.max(0, Math.min(2000, patch.jitterMs));
    }
    if (patch.failureRate !== undefined) {
      existing.failureRate = Math.max(0, Math.min(1, patch.failureRate));
    }
    if (patch.forcedOutage !== undefined) {
      existing.forcedOutage = Boolean(patch.forcedOutage);
    }
    if (patch.costPer1kTokensUsd !== undefined) {
      existing.costPer1kTokensUsd = Math.max(0.0001, patch.costPer1kTokensUsd);
    }
    if (patch.geminiModel !== undefined && patch.geminiModel.trim()) {
      existing.geminiModel = patch.geminiModel.trim();
    }
    if (patch.upstreamUrl !== undefined) {
      existing.upstreamUrl = patch.upstreamUrl.trim() || undefined;
    }
    if (patch.apiKey !== undefined) {
      existing.apiKey = patch.apiKey.trim() || undefined;
    }
    return { ...existing, apiKey: existing.apiKey ? '***configured***' : undefined };
  }

  public async invoke(
    providerId: string,
    prompt: string,
    options?: UpstreamCallOptions
  ): Promise<UpstreamCallResult> {
    const cfg = this.providers.get(providerId);
    if (!cfg) {
      throw new Error(`Provider ${providerId} not found`);
    }

    const start = performance.now();

    // Always respect Chaos Engineering Outage / Failure Injection first (even in Live Gemini mode!)
    if (cfg.forcedOutage) {
      await sleep(Math.min(60, cfg.baseLatencyMs));
      throw new Error(`503 Service Unavailable: ${cfg.name} is experiencing an outage`);
    }
    if (cfg.failureRate > 0 && Math.random() < cfg.failureRate) {
      await sleep(Math.min(60, cfg.baseLatencyMs));
      throw new Error(`502 Upstream Gateway Timeout from ${cfg.name}`);
    }

    const geminiKey = cfg.apiKey || getConfiguredGeminiKey();

    // 1. Live Google Gemini REST API Execution
    if (geminiKey && cfg.geminiModel) {
      const targetGeminiModel = cfg.geminiModel;
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        targetGeminiModel
      )}:generateContent`;

      const generationConfig: Record<string, unknown> = {
        temperature: 0.2,
        ...(options?.responseMimeType ? { responseMimeType: options.responseMimeType } : {}),
      };
      if (targetGeminiModel === 'gemini-3.5-flash') {
        generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
      }

      const geminiBody: Record<string, unknown> = {
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }],
          },
        ],
        generationConfig,
      };

      if (options?.systemInstruction) {
        geminiBody.system_instruction = {
          parts: [{ text: options.systemInstruction }],
        };
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKey,
        },
        body: JSON.stringify(geminiBody),
        signal: AbortSignal.timeout(45_000),
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(
          `Gemini API HTTP ${response.status} on ${targetGeminiModel}: ${errText.slice(0, 180)}`
        );
      }

      const data = (await response.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };

      const output =
        data.candidates?.[0]?.content?.parts
          ?.filter((p) => !p.thought)
          ?.map((p) => p.text ?? '')
          .join('')
          .trim() || 'No content returned from Gemini.';

      const tokensUsed =
        data.usageMetadata?.totalTokenCount ??
        Math.max(40, Math.ceil((prompt.length + output.length) / 3.8));

      const costUsd =
        Math.round(((tokensUsed / 1000) * cfg.costPer1kTokensUsd) * 1_000_000) / 1_000_000;

      return {
        providerId: cfg.id,
        providerName: cfg.name,
        resolvedModel: targetGeminiModel,
        liveMode: true,
        output,
        tokensUsed,
        costUsd,
        latencyMs: Math.round((performance.now() - start) * 10) / 10,
      };
    }

    // 2. Optional Custom OpenAI-Compatible Upstream Endpoint
    if (cfg.upstreamUrl && cfg.apiKey) {
      const targetModel = options?.model ?? 'gpt-4o';
      const messages = [];
      if (options?.systemInstruction) {
        messages.push({ role: 'system', content: options.systemInstruction });
      }
      messages.push({ role: 'user', content: prompt });

      const response = await fetch(cfg.upstreamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({ model: targetModel, messages }),
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        throw new Error(`Upstream HTTP ${response.status} from ${cfg.name}`);
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { total_tokens?: number };
      };
      const output = data.choices?.[0]?.message?.content ?? JSON.stringify(data);
      const tokensUsed =
        data.usage?.total_tokens ?? Math.max(60, Math.ceil((prompt.length + output.length) / 3.5));
      const costUsd =
        Math.round(((tokensUsed / 1000) * cfg.costPer1kTokensUsd) * 1_000_000) / 1_000_000;

      return {
        providerId: cfg.id,
        providerName: cfg.name,
        resolvedModel: targetModel,
        liveMode: true,
        output,
        tokensUsed,
        costUsd,
        latencyMs: Math.round((performance.now() - start) * 10) / 10,
      };
    }

    // 3. Offline Simulation Fallback (when no GEMINI_API_KEY is configured yet)
    const simulatedDelay = cfg.baseLatencyMs + Math.random() * cfg.jitterMs;
    await sleep(simulatedDelay);

    const resolvedModel = cfg.geminiModel ?? options?.model ?? 'gemini-2.5-flash';
    const output = synthesizeSimulatedResponse(
      prompt,
      cfg.name,
      resolvedModel,
      options?.responseMimeType
    );
    const tokensUsed = Math.max(
      110,
      Math.min(2000, Math.round((prompt.length + output.length) * 1.15))
    );
    const costUsd =
      Math.round(((tokensUsed / 1000) * cfg.costPer1kTokensUsd) * 1_000_000) / 1_000_000;

    return {
      providerId: cfg.id,
      providerName: cfg.name,
      resolvedModel,
      liveMode: false,
      output,
      tokensUsed,
      costUsd,
      latencyMs: Math.round((performance.now() - start) * 10) / 10,
    };
  }
}

/**
 * Validates a Gemini API key by checking Google's models endpoint.
 */
export async function verifyGeminiApiKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
  try {
    const res = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash',
      {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey.trim() },
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { valid: false, error: `Google API returned HTTP ${res.status}: ${text.slice(0, 140)}` };
    }
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Network error verifying Gemini API key',
    };
  }
}
