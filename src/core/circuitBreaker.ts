import type { CircuitState } from '../types.ts';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  windowMs?: number;
  openCooldownMs?: number;
  halfOpenSuccessThreshold?: number;
  maxHalfOpenInFlight?: number;
  nowFn?: () => number;
}

export interface CircuitSnapshot {
  providerId: string;
  state: CircuitState;
  recentFailures: number;
  failureThreshold: number;
  cooldownRemainingMs: number;
  totalTrips: number;
  lastError?: string;
}

/**
 * Classic 3-State Circuit Breaker (CLOSED -> OPEN -> HALF_OPEN -> CLOSED)
 * Protects downstream APIs from cascading failures and enables sub-millisecond fast-failover.
 */
export class CircuitBreaker {
  public readonly providerId: string;
  private state: CircuitState = 'CLOSED';
  private failureTimestamps: number[] = [];
  private openedAtMs = 0;
  private halfOpenSuccesses = 0;
  private halfOpenInFlight = 0;
  private totalTrips = 0;
  private lastError?: string;

  private readonly failureThreshold: number;
  private readonly windowMs: number;
  private readonly openCooldownMs: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly maxHalfOpenInFlight: number;
  private readonly nowFn: () => number;

  constructor(providerId: string, options?: CircuitBreakerOptions) {
    this.providerId = providerId;
    this.failureThreshold = options?.failureThreshold ?? 3;
    this.windowMs = options?.windowMs ?? 30_000;
    this.openCooldownMs = options?.openCooldownMs ?? 12_000;
    this.halfOpenSuccessThreshold = options?.halfOpenSuccessThreshold ?? 2;
    this.maxHalfOpenInFlight = options?.maxHalfOpenInFlight ?? 1;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  /**
   * Determines whether a request is permitted to execute against this provider.
   */
  public acquirePermission(): { allowed: boolean; state: CircuitState; reason?: string } {
    const now = this.nowFn();
    this.evaluateStateTimeout(now);

    if (this.state === 'CLOSED') {
      return { allowed: true, state: 'CLOSED' };
    }

    if (this.state === 'OPEN') {
      const remaining = Math.max(0, this.openCooldownMs - (now - this.openedAtMs));
      return {
        allowed: false,
        state: 'OPEN',
        reason: `Circuit OPEN for ${this.providerId} (${remaining}ms cooldown remaining)`,
      };
    }

    // HALF_OPEN: allow strictly bounded probe traffic
    if (this.halfOpenInFlight < this.maxHalfOpenInFlight) {
      this.halfOpenInFlight++;
      return { allowed: true, state: 'HALF_OPEN' };
    }

    return {
      allowed: false,
      state: 'HALF_OPEN',
      reason: `Circuit HALF_OPEN probe already in flight for ${this.providerId}`,
    };
  }

  public recordSuccess(): void {
    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.halfOpenSuccesses++;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.transitionTo('CLOSED');
      }
      return;
    }

    if (this.state === 'CLOSED') {
      this.pruneOldFailures(this.nowFn());
    }
  }

  public recordFailure(errorMessage?: string): void {
    const now = this.nowFn();
    this.lastError = errorMessage ?? 'Upstream provider error';

    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.trip(now);
      return;
    }

    this.pruneOldFailures(now);
    this.failureTimestamps.push(now);

    if (this.failureTimestamps.length >= this.failureThreshold) {
      this.trip(now);
    }
  }

  private trip(now: number): void {
    this.state = 'OPEN';
    this.openedAtMs = now;
    this.halfOpenSuccesses = 0;
    this.halfOpenInFlight = 0;
    this.totalTrips++;
  }

  private transitionTo(next: CircuitState): void {
    this.state = next;
    if (next === 'CLOSED') {
      this.failureTimestamps = [];
      this.halfOpenSuccesses = 0;
      this.halfOpenInFlight = 0;
      this.lastError = undefined;
    } else if (next === 'HALF_OPEN') {
      this.halfOpenSuccesses = 0;
      this.halfOpenInFlight = 0;
    }
  }

  private evaluateStateTimeout(now: number): void {
    if (this.state === 'OPEN' && now - this.openedAtMs >= this.openCooldownMs) {
      this.transitionTo('HALF_OPEN');
    }
  }

  private pruneOldFailures(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.failureTimestamps.length > 0 && this.failureTimestamps[0] < cutoff) {
      this.failureTimestamps.shift();
    }
  }

  public reset(): void {
    this.transitionTo('CLOSED');
    this.totalTrips = 0;
  }

  public snapshot(): CircuitSnapshot {
    const now = this.nowFn();
    this.evaluateStateTimeout(now);
    this.pruneOldFailures(now);

    const cooldownRemainingMs =
      this.state === 'OPEN' ? Math.max(0, this.openCooldownMs - (now - this.openedAtMs)) : 0;

    return {
      providerId: this.providerId,
      state: this.state,
      recentFailures: this.failureTimestamps.length,
      failureThreshold: this.failureThreshold,
      cooldownRemainingMs,
      totalTrips: this.totalTrips,
      lastError: this.lastError,
    };
  }
}
