export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type CacheHitType = 'MISS' | 'EXACT' | 'SEMANTIC';

export type RequestOutcome =
  | 'SUCCESS_PRIMARY'
  | 'SUCCESS_FALLBACK'
  | 'CACHE_HIT_EXACT'
  | 'CACHE_HIT_SEMANTIC'
  | 'RATE_LIMITED'
  | 'BUDGET_EXCEEDED'
  | 'UPSTREAM_ERROR';

export interface GatewayRequest {
  tenantId: string;
  prompt: string;
  model?: string;
  bypassCache?: boolean;
  maxTokens?: number;
  metadata?: Record<string, string>;
}

export interface GatewayResponse {
  requestId: string;
  tenantId: string;
  provider: string;
  model: string;
  output: string;
  cache: {
    hit: boolean;
    type: CacheHitType;
    similarity: number;
  };
  failoverUsed: boolean;
  latencyMs: number;
  tokensUsed: number;
  costUsd: number;
  savedUsd: number;
  outcome: RequestOutcome;
  rateLimit: {
    remaining: number;
    limit: number;
    resetMs: number;
  };
  timestamp: string;
}

export interface TenantPolicy {
  tenantId: string;
  name: string;
  requestsPerMinute: number;
  burstCapacity: number;
  dailyBudgetUsd: number;
}

export interface ProviderSimulationConfig {
  id: string;
  name: string;
  role: 'primary' | 'fallback';
  baseLatencyMs: number;
  jitterMs: number;
  failureRate: number; // 0.0 to 1.0
  forcedOutage: boolean;
  costPer1kTokensUsd: number;
  upstreamUrl?: string;
  apiKey?: string;
}

export interface TelemetryRecord {
  requestId: string;
  tenantId: string;
  promptPreview: string;
  provider: string;
  outcome: RequestOutcome;
  cacheType: CacheHitType;
  similarity: number;
  failoverUsed: boolean;
  latencyMs: number;
  tokensUsed: number;
  costUsd: number;
  savedUsd: number;
  statusCode: number;
  createdAt: string;
}
