export interface RateLimitCheckResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterMs: number;
  resetMs: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
  lastSeenMs: number;
}

/**
 * Per-tenant Token-Bucket Rate Limiter with continuous sub-second refill.
 * Allows short bursts up to `burstCapacity` while enforcing sustained `requestsPerMinute`.
 */
export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly staleTtlMs: number;
  private readonly nowFn: () => number;

  constructor(options?: { staleTtlMs?: number; nowFn?: () => number }) {
    this.staleTtlMs = options?.staleTtlMs ?? 15 * 60 * 1000;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  public consume(
    tenantId: string,
    requestsPerMinute: number,
    burstCapacity: number,
    cost = 1
  ): RateLimitCheckResult {
    const now = this.nowFn();
    const capacity = Math.max(1, burstCapacity);
    const refillRatePerMs = Math.max(1, requestsPerMinute) / 60_000;

    let bucket = this.buckets.get(tenantId);
    if (!bucket) {
      bucket = {
        tokens: capacity,
        lastRefillMs: now,
        lastSeenMs: now,
      };
      this.buckets.set(tenantId, bucket);
    } else {
      const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
      const refilled = elapsedMs * refillRatePerMs;
      bucket.tokens = Math.min(capacity, bucket.tokens + refilled);
      bucket.lastRefillMs = now;
      bucket.lastSeenMs = now;
    }

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      const missingTokens = capacity - bucket.tokens;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        limit: capacity,
        retryAfterMs: 0,
        resetMs: Math.ceil(missingTokens / refillRatePerMs),
      };
    }

    const deficit = cost - bucket.tokens;
    const retryAfterMs = Math.ceil(deficit / refillRatePerMs);
    const resetMs = Math.ceil((capacity - bucket.tokens) / refillRatePerMs);

    return {
      allowed: false,
      remaining: 0,
      limit: capacity,
      retryAfterMs,
      resetMs,
    };
  }

  public inspect(tenantId: string, burstCapacity: number, requestsPerMinute: number): {
    availableTokens: number;
    capacity: number;
  } {
    const bucket = this.buckets.get(tenantId);
    if (!bucket) {
      return { availableTokens: burstCapacity, capacity: burstCapacity };
    }
    const now = this.nowFn();
    const refillRatePerMs = Math.max(1, requestsPerMinute) / 60_000;
    const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
    const current = Math.min(burstCapacity, bucket.tokens + elapsedMs * refillRatePerMs);
    return {
      availableTokens: Math.floor(current * 100) / 100,
      capacity: burstCapacity,
    };
  }

  public resetTenant(tenantId: string): void {
    this.buckets.delete(tenantId);
  }

  public resetAll(): void {
    this.buckets.clear();
  }

  public pruneStale(): number {
    const now = this.nowFn();
    let removed = 0;
    for (const [key, bucket] of this.buckets.entries()) {
      if (now - bucket.lastSeenMs > this.staleTtlMs) {
        this.buckets.delete(key);
        removed++;
      }
    }
    return removed;
  }
}
