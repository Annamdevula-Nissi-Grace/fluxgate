import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CircuitBreaker } from '../src/core/circuitBreaker.ts';
import { TokenBucketRateLimiter } from '../src/core/rateLimiter.ts';
import { SemanticResponseCache, cosineSimilarity, embedText } from '../src/core/semanticCache.ts';

describe('TokenBucketRateLimiter', () => {
  it('allows burst up to capacity, blocks excess, and refills continuously over time', () => {
    let clock = 1_000_000;
    const limiter = new TokenBucketRateLimiter({ nowFn: () => clock });

    // 60 RPM => 1 token per 1000ms, burst = 3
    assert.equal(limiter.consume('tenant-a', 60, 3).allowed, true);
    assert.equal(limiter.consume('tenant-a', 60, 3).allowed, true);
    const third = limiter.consume('tenant-a', 60, 3);
    assert.equal(third.allowed, true);
    assert.equal(third.remaining, 0);

    // 4th immediate call must be throttled with exact retryAfterMs = 1000ms
    const blocked = limiter.consume('tenant-a', 60, 3);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterMs, 1000);

    // Advance clock 500ms -> 0.5 tokens (still < 1)
    clock += 500;
    const halfWay = limiter.consume('tenant-a', 60, 3);
    assert.equal(halfWay.allowed, false);
    assert.equal(halfWay.retryAfterMs, 500);

    // Advance remaining 500ms -> 1.0 token refilled
    clock += 500;
    const refilled = limiter.consume('tenant-a', 60, 3);
    assert.equal(refilled.allowed, true);
  });
});

describe('SemanticResponseCache', () => {
  it('distinguishes high-similarity paraphrases from unrelated domain prompts', () => {
    const v1 = embedText('How do I reset my account password?');
    const v2 = embedText('Steps to reset password on my account');
    const v3 = embedText('Optimize Kubernetes cluster FinOps cloud billing');

    const simRelated = cosineSimilarity(v1, v2);
    const simUnrelated = cosineSimilarity(v1, v3);

    assert.ok(simRelated >= 0.78, `Expected paraphrase similarity >= 0.78, got ${simRelated}`);
    assert.ok(simUnrelated < 0.35, `Expected unrelated similarity < 0.35, got ${simUnrelated}`);
  });

  it('serves Tier-1 EXACT hits, Tier-2 SEMANTIC hits, and enforces LRU + TTL eviction', () => {
    let clock = 5_000_000;
    const cache = new SemanticResponseCache({
      maxEntries: 2,
      ttlMs: 10_000,
      similarityThreshold: 0.76,
      nowFn: () => clock,
    });

    cache.set('gpt-4o', 'How do I reset my account password?', {
      output: 'Reset via Security Settings',
      provider: 'openai-primary',
      model: 'gpt-4o',
      tokensUsed: 120,
      originalCostUsd: 0.0018,
    });

    // Tier-1 Exact hit (case & whitespace normalized)
    const exact = cache.lookup('gpt-4o', '  how do i RESET my account password? ');
    assert.equal(exact.hit, true);
    assert.equal(exact.type, 'EXACT');
    assert.equal(exact.similarity, 1.0);

    // Tier-2 Semantic hit
    const semantic = cache.lookup('gpt-4o', 'Steps to reset password on my account');
    assert.equal(semantic.hit, true);
    assert.equal(semantic.type, 'SEMANTIC');
    assert.equal(semantic.payload?.output, 'Reset via Security Settings');

    // LRU Eviction test (maxEntries = 2)
    cache.set('gpt-4o', 'Diagnose Postgres slow SQL index query', {
      output: 'Use EXPLAIN ANALYZE',
      provider: 'openai-primary',
      model: 'gpt-4o',
      tokensUsed: 100,
      originalCostUsd: 0.0015,
    });
    cache.set('gpt-4o', 'Configure AWS S3 bucket lifecycle policy', {
      output: 'Transition to Glacier',
      provider: 'openai-primary',
      model: 'gpt-4o',
      tokensUsed: 100,
      originalCostUsd: 0.0015,
    });

    // Password entry was oldest -> must be evicted
    const evicted = cache.lookup('gpt-4o', 'How do I reset my account password?');
    assert.equal(evicted.hit, false);

    // TTL Expiration test
    clock += 15_000;
    const expired = cache.lookup('gpt-4o', 'Configure AWS S3 bucket lifecycle policy');
    assert.equal(expired.hit, false);
  });
});

describe('CircuitBreaker FSM', () => {
  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED and re-opens on failed probe', () => {
    let clock = 2_000_000;
    const cb = new CircuitBreaker('openai-primary', {
      failureThreshold: 3,
      windowMs: 10_000,
      openCooldownMs: 5_000,
      halfOpenSuccessThreshold: 2,
      maxHalfOpenInFlight: 1,
      nowFn: () => clock,
    });

    assert.equal(cb.snapshot().state, 'CLOSED');

    // Record 3 failures within window -> trips to OPEN
    cb.recordFailure('503 error 1');
    cb.recordFailure('503 error 2');
    assert.equal(cb.snapshot().state, 'CLOSED');
    cb.recordFailure('503 error 3');
    assert.equal(cb.snapshot().state, 'OPEN');
    assert.equal(cb.acquirePermission().allowed, false);

    // Advance past cooldown -> enters HALF_OPEN and allows only 1 concurrent probe
    clock += 5_100;
    const probe1 = cb.acquirePermission();
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.state, 'HALF_OPEN');

    const concurrentBlocked = cb.acquirePermission();
    assert.equal(concurrentBlocked.allowed, false);

    // Failed probe immediately trips back to OPEN
    cb.recordFailure('Still down');
    assert.equal(cb.snapshot().state, 'OPEN');

    // Wait cooldown again and succeed twice -> returns to CLOSED
    clock += 5_100;
    assert.equal(cb.acquirePermission().allowed, true);
    cb.recordSuccess();
    assert.equal(cb.snapshot().state, 'HALF_OPEN');

    assert.equal(cb.acquirePermission().allowed, true);
    cb.recordSuccess();
    assert.equal(cb.snapshot().state, 'CLOSED');
  });
});
