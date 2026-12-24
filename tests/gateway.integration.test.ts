import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createGatewayServer } from '../src/app.ts';
import { FluxGateEngine } from '../src/gatewayEngine.ts';

describe('FluxGate End-to-End HTTP Integration', () => {
  let engine: FluxGateEngine;
  let baseUrl = '';
  let server: ReturnType<typeof createGatewayServer>;

  before(async () => {
    engine = new FluxGateEngine({
      dbPath: ':memory:',
      providers: [
        {
          id: 'openai-primary',
          name: 'OpenAI Primary',
          role: 'primary',
          baseLatencyMs: 5,
          jitterMs: 2,
          failureRate: 0,
          forcedOutage: false,
          costPer1kTokensUsd: 0.02,
        },
        {
          id: 'anthropic-fallback',
          name: 'Anthropic Failover',
          role: 'fallback',
          baseLatencyMs: 5,
          jitterMs: 2,
          failureRate: 0,
          forcedOutage: false,
          costPer1kTokensUsd: 0.015,
        },
      ],
      circuitOptions: {
        failureThreshold: 2,
        openCooldownMs: 10_000,
      },
    });

    server = createGatewayServer(engine);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    engine.close();
  });

  it('serves health check and dashboard HTML', async () => {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    const body = (await health.json()) as { status: string };
    assert.equal(body.status, 'ok');

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('FluxGate'));
  });

  it('completes cold request on primary, then hits EXACT and SEMANTIC cache at $0 cost', async () => {
    const coldRes = await fetch(`${baseUrl}/v1/gateway/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'acme-prod',
        prompt: 'How do I reset my account password and rotate credentials?',
      }),
    });
    assert.equal(coldRes.status, 200);
    const cold = (await coldRes.json()) as { outcome: string; costUsd: number };
    assert.equal(cold.outcome, 'SUCCESS_PRIMARY');
    assert.ok(cold.costUsd > 0);

    // Exact cache hit
    const exactRes = await fetch(`${baseUrl}/v1/gateway/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'acme-prod',
        prompt: 'How do I reset my account password and rotate credentials?',
      }),
    });
    const exact = (await exactRes.json()) as { outcome: string; costUsd: number; savedUsd: number };
    assert.equal(exact.outcome, 'CACHE_HIT_EXACT');
    assert.equal(exact.costUsd, 0);
    assert.ok(exact.savedUsd > 0);

    // Semantic cache hit
    const semRes = await fetch(`${baseUrl}/v1/gateway/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'acme-prod',
        prompt: 'Steps to reset password on my account and rotate credentials',
      }),
    });
    const sem = (await semRes.json()) as { outcome: string; costUsd: number };
    assert.equal(sem.outcome, 'CACHE_HIT_SEMANTIC');
    assert.equal(sem.costUsd, 0);
  });

  it('supports drop-in OpenAI SDK /v1/chat/completions format', async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': 'acme-prod' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Explain token bucket rate limiting' }],
      }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      object: string;
      choices: Array<{ message: { content: string } }>;
      fluxgate: { provider: string };
    };
    assert.equal(data.object, 'chat.completion');
    assert.ok(data.choices[0].message.content.length > 20);
    assert.equal(data.fluxgate.provider, 'openai-primary');
  });

  it('trips primary circuit breaker during outage and fails over seamlessly to secondary', async () => {
    await fetch(`${baseUrl}/api/providers/openai-primary`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forcedOutage: true }),
    });

    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${baseUrl}/v1/gateway/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId: 'analytics-batch',
          prompt: `Unique failover test query #${i}`,
          bypassCache: true,
        }),
      });
      assert.equal(res.status, 200);
      const payload = (await res.json()) as { outcome: string; failoverUsed: boolean; provider: string };
      assert.equal(payload.outcome, 'SUCCESS_FALLBACK');
      assert.equal(payload.failoverUsed, true);
      assert.equal(payload.provider, 'anthropic-fallback');
    }

    const stateRes = await fetch(`${baseUrl}/api/state`);
    const stateBody = (await stateRes.json()) as {
      state: { circuits: Array<{ providerId: string; state: string }> };
    };
    const primaryCircuit = stateBody.state.circuits.find((c) => c.providerId === 'openai-primary');
    assert.equal(primaryCircuit?.state, 'OPEN');

    // Heal primary and reset circuits for next tests
    await fetch(`${baseUrl}/api/providers/openai-primary`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forcedOutage: false }),
    });
    await fetch(`${baseUrl}/api/circuits/reset`, { method: 'POST' });
  });

  it('enforces Token-Bucket HTTP 429 and FinOps Daily Budget HTTP 402 guardrails', async () => {
    // Configure tight tenant policy: burst=2, budget=$0.01
    await fetch(`${baseUrl}/api/tenants/strict-tenant`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Strict Tenant',
        requestsPerMinute: 10,
        burstCapacity: 2,
        dailyBudgetUsd: 0.005,
      }),
    });

    // Request 1 succeeds (spends ~$0.006 > $0.005 cap)
    const r1 = await fetch(`${baseUrl}/v1/gateway/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'strict-tenant',
        prompt: 'First uncached query exceeding micro budget',
        bypassCache: true,
      }),
    });
    assert.equal(r1.status, 200);

    // Request 2 hits FinOps Daily Budget Cap -> HTTP 402
    const r2 = await fetch(`${baseUrl}/v1/gateway/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'strict-tenant',
        prompt: 'Second uncached query blocked by FinOps cap',
        bypassCache: true,
      }),
    });
    assert.equal(r2.status, 402);

    // Request 3 hits Token-Bucket Rate Limit -> HTTP 429 (burstCapacity = 2 exhausted)
    const r3 = await fetch(`${baseUrl}/v1/gateway/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'strict-tenant',
        prompt: 'Third immediate burst query blocked by token bucket',
      }),
    });
    assert.equal(r3.status, 429);
    assert.ok(r3.headers.get('retry-after'));
  });
});
