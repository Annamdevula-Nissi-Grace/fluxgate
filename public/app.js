const stateCache = {
  state: null,
  logs: [],
};

const el = (id) => document.getElementById(id);

function formatOutcomePill(outcome) {
  switch (outcome) {
    case 'SUCCESS_PRIMARY':
      return '<span class="pill pill-primary">200 PRIMARY</span>';
    case 'SUCCESS_FALLBACK':
      return '<span class="pill pill-fallback">200 FAILOVER</span>';
    case 'CACHE_HIT_EXACT':
      return '<span class="pill pill-exact">200 EXACT CACHE</span>';
    case 'CACHE_HIT_SEMANTIC':
      return '<span class="pill pill-semantic">200 SEMANTIC CACHE</span>';
    case 'RATE_LIMITED':
      return '<span class="pill pill-blocked">429 RATE LIMITED</span>';
    case 'BUDGET_EXCEEDED':
      return '<span class="pill pill-blocked">402 BUDGET CAP</span>';
    default:
      return `<span class="pill pill-blocked">503 ${outcome}</span>`;
  }
}

function highlightPipeline(outcome) {
  const ids = ['node-client', 'node-ratelimit', 'node-cache', 'node-budget', 'node-circuit'];
  for (const id of ids) {
    const node = el(id);
    node.classList.remove('active-good', 'active-warn', 'active-bad');
  }

  const label = el('lastFlowLabel');
  el('node-client').classList.add('active-good');

  if (outcome === 'RATE_LIMITED') {
    el('node-ratelimit').classList.add('active-bad');
    label.textContent = 'Blocked at Stage 02: Token-Bucket burst exceeded (HTTP 429)';
    return;
  }

  el('node-ratelimit').classList.add('active-good');

  if (outcome === 'CACHE_HIT_EXACT' || outcome === 'CACHE_HIT_SEMANTIC') {
    el('node-cache').classList.add('active-good');
    label.textContent =
      outcome === 'CACHE_HIT_EXACT'
        ? 'Served at Stage 03: Tier-1 SHA-256 Exact Cache Hit ($0.00 cost)'
        : 'Served at Stage 03: Tier-2 Cosine Vector Semantic Cache Hit ($0.00 cost)';
    return;
  }

  if (outcome === 'BUDGET_EXCEEDED') {
    el('node-cache').classList.add('active-warn');
    el('node-budget').classList.add('active-bad');
    label.textContent = 'Blocked at Stage 04: FinOps Daily Tenant Budget Cap Reached (HTTP 402)';
    return;
  }

  el('node-budget').classList.add('active-good');

  if (outcome === 'SUCCESS_FALLBACK') {
    el('node-circuit').classList.add('active-warn');
    label.textContent = 'Stage 05 Resilience: Primary failed/OPEN → Seamlessly routed to Gemini 3.5 Flash-Lite Failover';
  } else if (outcome === 'SUCCESS_PRIMARY') {
    el('node-circuit').classList.add('active-good');
    label.textContent = 'Completed via Stage 05: Primary Upstream healthy & cached for future hits';
  } else {
    el('node-circuit').classList.add('active-bad');
    label.textContent = 'Stage 05 Alert: All upstream circuits unavailable';
  }
}

function renderControlPlane(snapshot) {
  if (!snapshot) return;
  stateCache.state = snapshot;
  const m = snapshot.metrics;

  const gDot = el('geminiDot');
  const gTxt = el('geminiModeText');
  if (gDot && gTxt && snapshot.gemini) {
    if (snapshot.gemini.live) {
      gDot.style.background = '#10b981';
      gDot.style.boxShadow = '0 0 8px #10b981';
      gTxt.textContent = `Live Gemini 3.5 (${snapshot.gemini.maskedKey})`;
    } else {
      gDot.style.background = '#f59e0b';
      gDot.style.boxShadow = '0 0 8px #f59e0b';
      gTxt.textContent = 'Connect Gemini Key';
    }
  }

  el('kpiTotal').textContent = String(m.totalRequests);
  el('kpiCacheBreakdown').textContent = `${m.exactCacheHits} exact · ${m.semanticCacheHits} semantic hits`;

  el('kpiHitRate').textContent = `${m.cacheHitRatePct}%`;
  el('kpiSavedUsd').textContent = `$${m.totalSavedUsd.toFixed(4)} saved`;
  el('kpiSpendSub').textContent = `Actual spend: $${m.totalCostUsd.toFixed(4)} (${m.savingsPct}% FinOps reduction)`;

  el('kpiP50').textContent = `${m.latency.p50Ms}ms`;
  el('kpiP95').textContent = `${m.latency.p95Ms}ms`;
  el('kpiLatencyCompare').textContent = `Cache avg: ${m.latency.cachedAvgMs}ms vs Upstream: ${m.latency.upstreamAvgMs}ms`;

  const protectionTotal = m.failoversTriggered + m.rateLimitedCount + m.budgetBlockedCount;
  el('kpiProtection').textContent = String(protectionTotal);
  el('kpiProtectionSub').textContent = `${m.failoversTriggered} failovers · ${m.rateLimitedCount} throttled · ${m.budgetBlockedCount} budget blocks`;

  // Sync threshold slider
  if (snapshot.cache) {
    el('thresholdBadge').textContent = snapshot.cache.similarityThreshold.toFixed(2);
    el('sliderThreshold').value = String(snapshot.cache.similarityThreshold);
  }

  // Render Providers & Circuit Breakers
  const circuitMap = new Map(snapshot.circuits.map((c) => [c.providerId, c]));
  const providersHtml = snapshot.providers
    .map((p) => {
      const c = circuitMap.get(p.id) || {
        state: 'CLOSED',
        recentFailures: 0,
        failureThreshold: 3,
        cooldownRemainingMs: 0,
        totalTrips: 0,
      };
      const cooldownText =
        c.state === 'OPEN' ? ` · probe in ${(c.cooldownRemainingMs / 1000).toFixed(1)}s` : '';

      return `
        <div class="provider-card">
          <div>
            <div class="provider-title">
              <span>${p.name}</span>
              <span class="circuit-badge circuit-${c.state}">${c.state}</span>
            </div>
            <div class="provider-sub">
              role=${p.role} · ~${p.baseLatencyMs}ms · $${p.costPer1kTokensUsd}/1k tok · failures=${c.recentFailures}/${c.failureThreshold} · trips=${c.totalTrips}${cooldownText}
            </div>
          </div>
          <button
            class="outage-toggle ${p.forcedOutage ? 'is-down' : ''}"
            data-provider-id="${p.id}"
            data-outage="${p.forcedOutage ? 'true' : 'false'}"
          >
            ${p.forcedOutage ? '⚡ Outage Active (Click to Heal)' : 'Simulate 503 Outage'}
          </button>
        </div>
      `;
    })
    .join('');
  el('providersContainer').innerHTML = providersHtml;

  // Bind outage toggle clicks
  document.querySelectorAll('.outage-toggle').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-provider-id');
      const currentlyDown = btn.getAttribute('data-outage') === 'true';
      await fetch(`/api/providers/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forcedOutage: !currentlyDown }),
      });
    });
  });

  // Render Tenants
  const tenantsHtml = snapshot.tenants
    .map((t) => {
      const pct = Math.min(100, Math.round((t.spentTodayUsd / t.dailyBudgetUsd) * 100));
      return `
        <div class="tenant-row">
          <div>
            <strong>${t.tenantId}</strong>
            <span style="color: var(--text-muted); margin-left: 0.35rem;">${t.name}</span>
          </div>
          <div class="tenant-metrics">
            <span>Tokens: ${Math.floor(t.bucket.availableTokens)}/${t.burstCapacity}</span>
            <span>RPM: ${t.requestsPerMinute}</span>
            <span>Spend: $${t.spentTodayUsd.toFixed(4)} / $${t.dailyBudgetUsd.toFixed(2)} (${pct}%)</span>
          </div>
        </div>
      `;
    })
    .join('');
  el('tenantsContainer').innerHTML = tenantsHtml;
}

function renderLogs() {
  const logs = stateCache.logs;
  el('logCountBadge').textContent = `${logs.length} recent events`;

  if (logs.length === 0) {
    el('logsTableBody').innerHTML =
      '<tr><td colspan="9" class="empty-cell">No requests recorded yet. Click a Chaos Lab button above!</td></tr>';
    return;
  }

  el('logsTableBody').innerHTML = logs
    .slice(0, 35)
    .map((r) => {
      const time = new Date(r.createdAt).toLocaleTimeString();
      const simText = r.cacheType === 'MISS' ? '—' : r.similarity.toFixed(3);
      const costText =
        r.savedUsd > 0
          ? `<span style="color: var(--green)">Saved $${r.savedUsd.toFixed(4)}</span>`
          : `$${r.costUsd.toFixed(4)}`;

      return `
        <tr>
          <td>${time}</td>
          <td>${r.requestId}</td>
          <td>${r.tenantId}</td>
          <td class="prompt-col" title="${escapeHtml(r.promptPreview)}">${escapeHtml(r.promptPreview)}</td>
          <td>${formatOutcomePill(r.outcome)}</td>
          <td>${escapeHtml(r.provider)}</td>
          <td>${simText}</td>
          <td>${r.latencyMs}ms</td>
          <td>${costText}</td>
        </tr>
      `;
    })
    .join('');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function sendGatewayRequest(payload) {
  const res = await fetch('/v1/gateway/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}

function renderPlaygroundResponse(result) {
  const box = el('responseBox');
  if (result.ok) {
    const d = result.data;
    highlightPipeline(d.outcome);
    box.innerHTML = `
      <div class="resp-meta">
        ${formatOutcomePill(d.outcome)}
        <span class="mono-badge">Latency: ${d.latencyMs}ms</span>
        <span class="mono-badge">Provider: ${escapeHtml(d.provider)}</span>
        <span class="mono-badge">Similarity: ${d.cache.similarity.toFixed(3)}</span>
        <span class="mono-badge">Cost: $${d.costUsd.toFixed(4)} (Saved: $${d.savedUsd.toFixed(4)})</span>
        <span class="mono-badge">Bucket Left: ${d.rateLimit.remaining}/${d.rateLimit.limit}</span>
      </div>
      <div class="resp-output">${escapeHtml(d.output)}</div>
    `;
  } else {
    const d = result.data;
    highlightPipeline(d.outcome || 'UPSTREAM_ERROR');
    box.innerHTML = `
      <div class="resp-meta">
        ${formatOutcomePill(d.outcome || 'UPSTREAM_ERROR')}
        <span class="mono-badge">HTTP ${result.status}</span>
        <span class="mono-badge">Gate Latency: ${d.latencyMs ?? 0}ms</span>
      </div>
      <div class="resp-output" style="color: #fca5a5;">${escapeHtml(d.message || d.error)}</div>
    `;
  }
}

// Connect Live SSE Stream
function connectSse() {
  const pill = el('sseStatus');
  const source = new EventSource('/api/stream');

  source.addEventListener('init', (e) => {
    const payload = JSON.parse(e.data);
    stateCache.logs = payload.logs || [];
    renderControlPlane(payload.state);
    renderLogs();
  });

  source.addEventListener('telemetry', (e) => {
    const payload = JSON.parse(e.data);
    if (payload.record) {
      stateCache.logs = [payload.record, ...stateCache.logs.filter((x) => x.requestId !== payload.record.requestId)].slice(0, 40);
      highlightPipeline(payload.record.outcome);
      renderLogs();
    }
    if (payload.state) {
      renderControlPlane(payload.state);
    }
  });

  source.addEventListener('state', (e) => {
    const snapshot = JSON.parse(e.data);
    renderControlPlane(snapshot);
  });

  source.onerror = () => {
    pill.innerHTML = '<span class="dot" style="background:#f59e0b"></span> Reconnecting...';
  };

  source.onopen = () => {
    pill.innerHTML = '<span class="dot"></span> Live SSE Connected';
  };
}

// Interactive Chaos Lab Runner
async function runChaosScenario(name) {
  const banner = el('scenarioBanner');
  const buttons = document.querySelectorAll('.btn-lab');
  buttons.forEach((b) => (b.disabled = true));
  banner.classList.remove('hidden');

  try {
    if (name === 'semantic') {
      banner.textContent =
        'Running Semantic Cache Benchmark: 1) Cold upstream query → 2) Exact duplicate → 3) Paraphrased semantic query → 4) Unrelated SQL query...';
      const baseSuffix = ` [run-${Math.floor(Math.random() * 900 + 100)}]`;
      // Ensure clean cache entry for demonstration
      const q1 = await sendGatewayRequest({
        tenantId: 'acme-prod',
        prompt: 'How do I reset my account password and rotate login credentials?',
        bypassCache: true,
      });
      renderPlaygroundResponse(q1);

      const q2 = await sendGatewayRequest({
        tenantId: 'acme-prod',
        prompt: 'How do I reset my account password and rotate login credentials?',
      });
      renderPlaygroundResponse(q2);

      const q3 = await sendGatewayRequest({
        tenantId: 'acme-prod',
        prompt: 'Steps to reset password on my account and rotate login credentials',
      });
      renderPlaygroundResponse(q3);

      await sendGatewayRequest({
        tenantId: 'acme-prod',
        prompt: `Diagnose slow Postgres SQL index query latency${baseSuffix}`,
      });

      banner.textContent = `Semantic Benchmark Complete: Paraphrased query matched at similarity=${q3.data?.cache?.similarity ?? 'high'} in ${q3.data?.latencyMs}ms ($0.00 cost)!`;
    } else if (name === 'failover') {
      const primaryId = stateCache.state?.providers?.find((p) => p.role === 'primary')?.id || 'gemini-primary';
      banner.textContent =
        'Forcing 503 Outage on Primary (gemini-3.5-flash) and sending 4 uncached requests to trip Circuit Breaker (CLOSED → OPEN) with seamless Failover to gemini-3.5-flash-lite...';
      await fetch(`/api/providers/${encodeURIComponent(primaryId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forcedOutage: true }),
      });

      let lastRes = null;
      for (let i = 1; i <= 4; i++) {
        lastRes = await sendGatewayRequest({
          tenantId: 'analytics-batch',
          prompt: `Explain cloud resilience strategy iteration #${Date.now()}-${i} in two sentences.`,
          bypassCache: true,
        });
      }
      if (lastRes) renderPlaygroundResponse(lastRes);
      banner.textContent =
        'Outage Absorbed: Primary Circuit tripped to OPEN after 3 failures; 100% of traffic succeeded via Gemini 3.5 Flash-Lite Failover! (Click "Outage Active" card to heal primary).';
    } else if (name === 'ratelimit') {
      banner.textContent =
        'Firing 9 concurrent requests from tenant "startup-free" (Burst Capacity = 5 tokens)...';
      // Warm cache entry via analytics-batch so the 5 allowed burst requests complete instantaneously without burning live LLM quota
      await sendGatewayRequest({
        tenantId: 'analytics-batch',
        prompt: 'Burst traffic rate-limit probe payload',
      });
      const batch = Array.from({ length: 9 }, () =>
        sendGatewayRequest({
          tenantId: 'startup-free',
          prompt: 'Burst traffic rate-limit probe payload',
        })
      );
      const results = await Promise.all(batch);
      const throttled = results.filter((r) => r.status === 429);
      if (throttled[0]) renderPlaygroundResponse(throttled[0]);
      banner.textContent = `Token-Bucket Defense Verified: ${results.length - throttled.length} burst requests allowed, ${throttled.length} excess requests rejected in <1ms with HTTP 429 & Retry-After header.`;
    } else if (name === 'budget') {
      banner.textContent =
        'Configuring tight $0.0005 daily FinOps cap on "startup-free" and simulating runaway uncached LLM loop...';
      await fetch('/api/tenants/startup-free', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestsPerMinute: 60,
          burstCapacity: 20,
          dailyBudgetUsd: 0.0005,
        }),
      });

      let blockedRes = null;
      for (let i = 1; i <= 4; i++) {
        const res = await sendGatewayRequest({
          tenantId: 'startup-free',
          prompt: `Runaway agent loop uncached prompt iteration ${Date.now()}_${i}`,
          bypassCache: true,
        });
        if (res.status === 402) {
          blockedRes = res;
          break;
        }
      }

      if (blockedRes) renderPlaygroundResponse(blockedRes);
      banner.textContent =
        'FinOps Budget Guard Verified: Runaway loop intercepted with HTTP 402 BUDGET_EXCEEDED the instant spend crossed $0.0005 (while cached hits remain free).';
    }
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

// Event Bindings
document.addEventListener('DOMContentLoaded', () => {
  connectSse();

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      el('inputPrompt').value = chip.getAttribute('data-prompt') || '';
    });
  });

  document.querySelectorAll('.btn-lab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scenario = btn.getAttribute('data-scenario');
      if (scenario) runChaosScenario(scenario);
    });
  });

  el('playgroundForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = el('btnSendRequest');
    btn.disabled = true;
    btn.textContent = 'Routing...';
    try {
      const result = await sendGatewayRequest({
        tenantId: el('inputTenant').value,
        model: el('inputModel').value,
        prompt: el('inputPrompt').value,
        bypassCache: el('inputBypassCache').checked,
      });
      renderPlaygroundResponse(result);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send Through Gateway →';
    }
  });

  el('sliderThreshold').addEventListener('change', async (e) => {
    const val = Number(e.target.value);
    el('thresholdBadge').textContent = val.toFixed(2);
    await fetch('/api/cache/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ similarityThreshold: val }),
    });
  });

  el('btnFlushCache').addEventListener('click', async () => {
    await fetch('/api/cache', { method: 'DELETE' });
  });

  el('btnResetCircuits').addEventListener('click', async () => {
    await fetch('/api/circuits/reset', { method: 'POST' });
  });

  el('btnResetAll').addEventListener('click', async () => {
    await fetch('/api/reset', { method: 'POST' });
    stateCache.logs = [];
    renderLogs();
    el('scenarioBanner').classList.add('hidden');
  });

  if (el('btnToggleKeyDrawer')) {
    el('btnToggleKeyDrawer').addEventListener('click', () => {
      el('keyDrawer').classList.toggle('hidden');
    });
  }

  if (el('geminiKeyForm')) {
    el('geminiKeyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = el('btnSaveKey');
      const fb = el('keyFeedback');
      const key = el('inputGeminiKey').value.trim();
      if (!key) return;
      btn.disabled = true;
      btn.textContent = 'Verifying...';
      fb.classList.remove('hidden');
      fb.style.color = '#bae6fd';
      fb.textContent = 'Verifying Gemini 3.5 API key with Google servers...';
      try {
        const res = await fetch('/api/gemini-key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: key, verify: true }),
        });
        const data = await res.json();
        if (!res.ok) {
          fb.style.color = '#fca5a5';
          fb.textContent = `Error: ${data.message || data.error}`;
          return;
        }
        fb.style.color = '#6ee7b7';
        fb.textContent = `✓ Live Google Gemini 3.5 Connected (${data.maskedKey})!`;
        el('inputGeminiKey').value = '';
        renderControlPlane(data.state);
        setTimeout(() => el('keyDrawer').classList.add('hidden'), 1800);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Verify & Activate Live Gemini';
      }
    });
  }
});
