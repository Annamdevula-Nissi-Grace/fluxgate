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
  systemInstruction?: string;
  responseMimeType?: 'text/plain' | 'application/json';
  model?: string;
  bypassCache?: boolean;
  maxTokens?: number;
  metadata?: Record<string, string>;
}

export interface GatewayResponse {
  requestId: string;
  tenantId: string;
  provider: string;
  liveMode: boolean;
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
  geminiModel?: string;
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
  liveMode: boolean;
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

export type IncidentSeverity = 'SEV-1' | 'SEV-2' | 'SEV-3';
export type IncidentStatus = 'OPEN' | 'MITIGATED' | 'RESOLVED';

export interface IncidentAiAnalysis {
  severity: IncidentSeverity;
  category: string;
  executiveSummary: string;
  probableRootCause: string;
  remediationRunbook: string[];
  customerStatusUpdate: string;
  confidencePct: number;
}

export interface IncidentRecord {
  id: string;
  title: string;
  service: string;
  departmentTenant: string;
  reporter: string;
  rawSignal: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  analysis: IncidentAiAnalysis;
  gatewayMeta: {
    requestId: string;
    provider: string;
    liveMode: boolean;
    cacheType: CacheHitType;
    similarity: number;
    failoverUsed: boolean;
    latencyMs: number;
    tokensUsed: number;
    costUsd: number;
    savedUsd: number;
  };
  createdAt: string;
  updatedAt: string;
}
