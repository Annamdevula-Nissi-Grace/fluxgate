import type { ProviderSimulationConfig } from '../types.ts';

export interface UpstreamCallResult {
  providerId: string;
  providerName: string;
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
    keywords: ['refund', 'billing', 'invoice', 'charge', 'subscription'],
    answer:
      'Billing & refund policy: Pro-rated refunds are issued automatically within 14 days of plan downgrade or duplicate invoice detection. Check Billing -> Invoices -> Request Adjustment for instant ledger credit.',
  },
  {
    keywords: ['sql', 'index', 'postgres', 'query', 'slow', 'latency'],
    answer:
      'To fix high p99 SQL latency: inspect EXPLAIN (ANALYZE, BUFFERS), add a composite B-tree index matching WHERE + ORDER BY columns, avoid OFFSET pagination in favor of keyset cursors, and pool connections.',
  },
];

function synthesizeDomainResponse(prompt: string, providerName: string, model: string): string {
  const lower = prompt.toLowerCase();
  for (const item of KNOWLEDGE_RESPONSES) {
    if (item.keywords.some((kw) => lower.includes(kw))) {
      return `[${providerName} · ${model}] ${item.answer}`;
    }
  }
  const snippet = prompt.trim().slice(0, 90);
  return `[${providerName} · ${model}] Processed request "${snippet}". Recommended architecture: enforce idempotency keys, cache high-frequency reads with TTL + semantic similarity, and guard upstream dependencies with circuit breakers.`;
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
        id: 'openai-primary',
        name: 'OpenAI Primary (us-east)',
        role: 'primary',
        baseLatencyMs: 420,
        jitterMs: 160,
        failureRate: 0.0,
        forcedOutage: false,
        costPer1kTokensUsd: 0.015,
      },
      {
        id: 'anthropic-fallback',
        name: 'Anthropic Failover (us-west)',
        role: 'fallback',
        baseLatencyMs: 360,
        jitterMs: 120,
        failureRate: 0.0,
        forcedOutage: false,
        costPer1kTokensUsd: 0.012,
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
        'baseLatencyMs' | 'jitterMs' | 'failureRate' | 'forcedOutage' | 'costPer1kTokensUsd' | 'upstreamUrl' | 'apiKey'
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
    model = 'gpt-4o'
  ): Promise<UpstreamCallResult> {
    const cfg = this.providers.get(providerId);
    if (!cfg) {
      throw new Error(`Provider ${providerId} not found`);
    }

    const start = performance.now();

    // Optional live HTTP upstream mode when configured with real endpoint + API key
    if (cfg.upstreamUrl && cfg.apiKey && !cfg.forcedOutage) {
      const response = await fetch(cfg.upstreamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(8_000),
      });

      if (!response.ok) {
        throw new Error(`Upstream HTTP ${response.status} from ${cfg.name}`);
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { total_tokens?: number };
      };
      const output = data.choices?.[0]?.message?.content ?? JSON.stringify(data);
      const tokensUsed = data.usage?.total_tokens ?? Math.max(60, Math.ceil((prompt.length + output.length) / 3.5));
      const costUsd = Math.round(((tokensUsed / 1000) * cfg.costPer1kTokensUsd) * 1_000_000) / 1_000_000;

      return {
        providerId: cfg.id,
        providerName: cfg.name,
        output,
        tokensUsed,
        costUsd,
        latencyMs: Math.round((performance.now() - start) * 10) / 10,
      };
    }

    // Built-in deterministic/realistic upstream simulation mode
    const simulatedDelay = cfg.baseLatencyMs + Math.random() * cfg.jitterMs;
    await sleep(simulatedDelay);

    if (cfg.forcedOutage) {
      throw new Error(`503 Service Unavailable: ${cfg.name} is experiencing an outage`);
    }

    if (cfg.failureRate > 0 && Math.random() < cfg.failureRate) {
      throw new Error(`502 Upstream Gateway Timeout from ${cfg.name}`);
    }

    const output = synthesizeDomainResponse(prompt, cfg.name, model);
    const tokensUsed = Math.max(90, Math.min(1800, Math.round((prompt.length + output.length) * 1.45)));
    const costUsd = Math.round(((tokensUsed / 1000) * cfg.costPer1kTokensUsd) * 1_000_000) / 1_000_000;

    return {
      providerId: cfg.id,
      providerName: cfg.name,
      output,
      tokensUsed,
      costUsd,
      latencyMs: Math.round((performance.now() - start) * 10) / 10,
    };
  }
}
