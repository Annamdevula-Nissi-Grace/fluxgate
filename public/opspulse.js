const opsState = {
  incidents: [],
  selectedId: null,
  filter: 'ALL',
  gatewayState: null,
  postmortems: {},
};

const el = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sevBadge(sev) {
  const cls = sev === 'SEV-1' ? 'sev-1' : sev === 'SEV-2' ? 'sev-2' : 'sev-3';
  return `<span class="sev-badge ${cls}">${escapeHtml(sev)}</span>`;
}

function statusBadge(status) {
  const cls =
    status === 'RESOLVED' ? 'st-resolved' : status === 'MITIGATED' ? 'st-mitigated' : 'st-open';
  return `<span class="status-tag ${cls}">${escapeHtml(status)}</span>`;
}

function gatewayBadge(meta) {
  if (!meta) return '';
  if (meta.cacheType === 'EXACT') {
    return `<span class="pill pill-exact">⚡ EXACT CACHE · ${meta.latencyMs}ms · $0</span>`;
  }
  if (meta.cacheType === 'SEMANTIC') {
    return `<span class="pill pill-semantic">🧠 SEMANTIC HIT (${meta.similarity.toFixed(2)}) · ${meta.latencyMs}ms · $0</span>`;
  }
  if (meta.failoverUsed) {
    return `<span class="pill pill-fallback">🛡️ FAILOVER (${meta.liveMode ? 'LIVE FLASH-LITE' : 'SIM'}) · ${meta.latencyMs}ms</span>`;
  }
  return `<span class="pill pill-primary">${meta.liveMode ? '🟢 LIVE GEMINI 3.5' : '🧪 SIMULATED'} · ${meta.latencyMs}ms</span>`;
}

function renderTopGatewayShield(snapshot) {
  if (!snapshot) return;
  opsState.gatewayState = snapshot;

  // Topbar Gemini Key Pill
  const dot = el('geminiDot');
  const txt = el('geminiModeText');
  if (snapshot.gemini?.live) {
    dot.style.background = '#10b981';
    dot.style.boxShadow = '0 0 8px #10b981';
    txt.textContent = `Live Gemini 3.5 (${snapshot.gemini.maskedKey})`;
  } else {
    dot.style.background = '#f59e0b';
    dot.style.boxShadow = '0 0 8px #f59e0b';
    txt.textContent = 'Connect Live Gemini API Key';
  }

  // Circuit badges
  if (snapshot.circuits && snapshot.providers) {
    const pMap = new Map(snapshot.providers.map((p) => [p.id, p]));
    el('opsCircuitBadges').innerHTML = snapshot.circuits
      .map((c) => {
        const p = pMap.get(c.providerId);
        const modelLabel = p?.geminiModel || c.providerId;
        return `<span class="circuit-badge circuit-${c.state}">${escapeHtml(modelLabel)}: ${c.state}</span>`;
      })
      .join('');

    const primary = snapshot.providers.find((p) => p.role === 'primary');
    const btnOutage = el('btnTogglePrimaryOutage');
    if (primary && btnOutage) {
      btnOutage.setAttribute('data-provider-id', primary.id);
      btnOutage.setAttribute('data-down', primary.forcedOutage ? 'true' : 'false');
      btnOutage.className = `outage-toggle ${primary.forcedOutage ? 'is-down' : ''}`;
      btnOutage.textContent = primary.forcedOutage
        ? '⚡ Primary Outage Active (Click to Heal)'
        : 'Simulate Primary Gemini Outage';
    }
  }

  const m = snapshot.metrics;
  if (m) {
    el('opsCacheStat').textContent = `${m.cacheHitRatePct}% hit rate · $${m.totalSavedUsd.toFixed(4)} saved`;
    el('opsLatencyStat').textContent = `Cache: ${m.latency.cachedAvgMs}ms vs Upstream: ${m.latency.upstreamAvgMs}ms`;
  }
}

function renderIncidentList() {
  const container = el('incidentList');
  const filtered = opsState.incidents.filter((inc) => {
    if (opsState.filter === 'SEV-1') return inc.severity === 'SEV-1';
    if (opsState.filter === 'OPEN') return inc.status === 'OPEN';
    return true;
  });

  if (filtered.length === 0) {
    container.innerHTML =
      '<div class="empty-cell">No matching incidents. Submit a production signal above or run the Escalation Storm!</div>';
    return;
  }

  if (!opsState.selectedId || !opsState.incidents.some((i) => i.id === opsState.selectedId)) {
    opsState.selectedId = filtered[0].id;
  }

  container.innerHTML = filtered
    .map((inc) => {
      const active = inc.id === opsState.selectedId ? 'selected' : '';
      const time = new Date(inc.createdAt).toLocaleTimeString();
      return `
        <div class="incident-card ${active}" data-inc-id="${escapeHtml(inc.id)}">
          <div class="inc-card-top">
            <div class="inc-badges">
              ${sevBadge(inc.severity)}
              ${statusBadge(inc.status)}
              <code>${escapeHtml(inc.service)}</code>
            </div>
            <span class="inc-time">${escapeHtml(inc.id)} · ${time}</span>
          </div>
          <div class="inc-title">${escapeHtml(inc.title)}</div>
          <div class="inc-signal-preview">${escapeHtml(inc.rawSignal)}</div>
          <div class="inc-card-footer">
            ${gatewayBadge(inc.gatewayMeta)}
            <span class="inc-tenant">dept: ${escapeHtml(inc.departmentTenant)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.incident-card').forEach((card) => {
    card.addEventListener('click', () => {
      opsState.selectedId = card.getAttribute('data-inc-id');
      renderIncidentList();
      renderSelectedIncident();
    });
  });
}

function renderSelectedIncident() {
  const panel = el('incidentDetailPanel');
  const inc = opsState.incidents.find((i) => i.id === opsState.selectedId);

  if (!inc) {
    panel.innerHTML = `
      <div class="empty-detail">
        <div class="empty-icon">🛡️</div>
        <h3>OpsPulse Incident Command Center</h3>
        <p>Select or create an incident to view live Google Gemini 3.5 root-cause analysis, remediation runbooks, and FluxGate telemetry.</p>
      </div>
    `;
    return;
  }

  const a = inc.analysis;
  const g = inc.gatewayMeta;
  const postmortemMd = opsState.postmortems[inc.id];

  const runbookHtml = (a.remediationRunbook || [])
    .map(
      (step, idx) => `
      <div class="runbook-step">
        <span class="step-num">0${idx + 1}</span>
        <code>${escapeHtml(step)}</code>
      </div>
    `
    )
    .join('');

  panel.innerHTML = `
    <div class="detail-header">
      <div>
        <div class="inc-badges" style="margin-bottom: 0.45rem;">
          ${sevBadge(inc.severity)}
          ${statusBadge(inc.status)}
          <code>${escapeHtml(inc.service)}</code>
          <span class="mono-badge">${escapeHtml(inc.id)}</span>
          <span class="mono-badge">Confidence: ${a.confidencePct}%</span>
        </div>
        <h2>${escapeHtml(inc.title)}</h2>
      </div>
      <div class="lifecycle-btns">
        ${inc.status !== 'OPEN' ? '<button class="btn btn-xs" data-next-status="OPEN">Re-open</button>' : ''}
        ${inc.status !== 'MITIGATED' ? '<button class="btn btn-xs" data-next-status="MITIGATED">Mark Mitigated</button>' : ''}
        ${inc.status !== 'RESOLVED' ? '<button class="btn btn-xs" data-next-status="RESOLVED">Resolve Incident</button>' : ''}
        <button class="btn btn-primary btn-xs" id="btnGenPostmortem">✨ Generate AI Postmortem</button>
      </div>
    </div>

    <!-- FluxGate Routing Receipt -->
    <div class="gateway-receipt">
      <div class="receipt-title">FLUXGATE REAL-TIME AI TELEMETRY RECEIPT</div>
      <div class="receipt-grid">
        <div><span>Route</span><strong>${escapeHtml(g.provider)}</strong></div>
        <div><span>Engine Mode</span><strong>${g.liveMode ? '🟢 Live Google Gemini' : '🟠 Local Simulation'}</strong></div>
        <div><span>Cache Tier</span><strong>${g.cacheType}${g.cacheType !== 'MISS' ? ` (sim=${g.similarity})` : ''}</strong></div>
        <div><span>End-to-End Latency</span><strong>${g.latencyMs}ms</strong></div>
        <div><span>Tokens Processed</span><strong>${g.tokensUsed} tok</strong></div>
        <div><span>FinOps Cost / Saved</span><strong>${g.savedUsd > 0 ? `Saved $${g.savedUsd.toFixed(5)}` : `$${g.costUsd.toFixed(5)}`}</strong></div>
      </div>
    </div>

    <div class="detail-block">
      <h4>Raw Production Signal / Escalation Payload</h4>
      <pre class="raw-log-box">${escapeHtml(inc.rawSignal)}</pre>
    </div>

    <div class="detail-two-col">
      <div class="detail-block">
        <h4>Executive Impact Summary</h4>
        <p>${escapeHtml(a.executiveSummary)}</p>
      </div>
      <div class="detail-block">
        <h4>Probable Engineering Root Cause</h4>
        <p>${escapeHtml(a.probableRootCause)}</p>
      </div>
    </div>

    <div class="detail-block">
      <h4>Automated Remediation Runbook</h4>
      <div class="runbook-list">${runbookHtml}</div>
    </div>

    <div class="detail-block customer-comms-box">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h4>External Customer Status-Page Draft</h4>
        <button class="btn btn-xs" id="btnCopyComms">Copy Update</button>
      </div>
      <p id="customerUpdateText">${escapeHtml(a.customerStatusUpdate)}</p>
    </div>

    <div id="postmortemContainer" class="${postmortemMd ? 'detail-block postmortem-box' : 'hidden'}">
      ${
        postmortemMd
          ? `<h4>Blameless Engineering Postmortem (Generated via FluxGate)</h4><pre class="postmortem-pre">${escapeHtml(postmortemMd)}</pre>`
          : ''
      }
    </div>
  `;

  // Bind status updates
  panel.querySelectorAll('[data-next-status]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextStatus = btn.getAttribute('data-next-status');
      const res = await fetch(`/api/opspulse/incidents/${encodeURIComponent(inc.id)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (res.ok) {
        const { incident } = await res.json();
        opsState.incidents = opsState.incidents.map((x) => (x.id === incident.id ? incident : x));
        renderIncidentList();
        renderSelectedIncident();
      }
    });
  });

  // Bind copy comms
  const btnCopy = el('btnCopyComms');
  if (btnCopy) {
    btnCopy.addEventListener('click', () => {
      navigator.clipboard?.writeText(a.customerStatusUpdate);
      btnCopy.textContent = 'Copied ✓';
      setTimeout(() => (btnCopy.textContent = 'Copy Update'), 1500);
    });
  }

  // Bind postmortem generator
  const btnPm = el('btnGenPostmortem');
  if (btnPm) {
    btnPm.addEventListener('click', async () => {
      btnPm.disabled = true;
      btnPm.textContent = 'Generating via FluxGate...';
      try {
        const res = await fetch(
          `/api/opspulse/incidents/${encodeURIComponent(inc.id)}/postmortem`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tenantId: inc.departmentTenant }),
          }
        );
        const data = await res.json();
        if (!res.ok) {
          showBanner(`FluxGate Guardrail Blocked Postmortem: ${data.message || data.error}`, true);
          return;
        }
        opsState.postmortems[inc.id] = data.markdown;
        if (data.state) renderTopGatewayShield(data.state);
        renderSelectedIncident();
      } finally {
        btnPm.disabled = false;
        btnPm.textContent = '✨ Generate AI Postmortem';
      }
    });
  }
}

function showBanner(msg, isError = false) {
  const b = el('opsBanner');
  b.classList.remove('hidden');
  b.style.borderColor = isError ? 'rgba(239,68,68,0.5)' : 'rgba(56,189,248,0.4)';
  b.style.color = isError ? '#fecaca' : '#bae6fd';
  b.textContent = msg;
}

async function createIncidentRequest(payload) {
  const res = await fetch('/api/opspulse/incidents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}

function connectSse() {
  const source = new EventSource('/api/stream');

  source.addEventListener('init', (e) => {
    const payload = JSON.parse(e.data);
    renderTopGatewayShield(payload.state);
    if (Array.isArray(payload.incidents)) {
      opsState.incidents = payload.incidents;
      renderIncidentList();
      renderSelectedIncident();
    }
    // Auto-open key drawer gently if Live Gemini is not yet connected
    if (!payload.state?.gemini?.live) {
      el('keyDrawer').classList.remove('hidden');
    }
  });

  source.addEventListener('state', (e) => {
    renderTopGatewayShield(JSON.parse(e.data));
  });

  source.addEventListener('telemetry', (e) => {
    const payload = JSON.parse(e.data);
    if (payload.state) renderTopGatewayShield(payload.state);
  });

  source.addEventListener('incident', (e) => {
    const inc = JSON.parse(e.data);
    if (!opsState.incidents.some((x) => x.id === inc.id)) {
      opsState.incidents = [inc, ...opsState.incidents];
      opsState.selectedId = inc.id;
      renderIncidentList();
      renderSelectedIncident();
    }
  });

  source.addEventListener('incident_updated', (e) => {
    const inc = JSON.parse(e.data);
    opsState.incidents = opsState.incidents.map((x) => (x.id === inc.id ? inc : x));
    renderIncidentList();
    if (opsState.selectedId === inc.id) renderSelectedIncident();
  });

  source.addEventListener('incidents_cleared', () => {
    opsState.incidents = [];
    opsState.selectedId = null;
    renderIncidentList();
    renderSelectedIncident();
  });
}

document.addEventListener('DOMContentLoaded', () => {
  connectSse();

  // Key drawer toggle & submission
  el('btnToggleKeyDrawer').addEventListener('click', () => {
    el('keyDrawer').classList.toggle('hidden');
  });

  el('geminiKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = el('btnSaveKey');
    const fb = el('keyFeedback');
    const key = el('inputGeminiKey').value.trim();
    if (!key) return;

    btn.disabled = true;
    btn.textContent = 'Verifying with Google...';
    fb.classList.remove('hidden');
    fb.style.color = '#bae6fd';
    fb.textContent = 'Contacting generativelanguage.googleapis.com to validate Gemini 3.5 access...';

    try {
      const res = await fetch('/api/gemini-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key, verify: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        fb.style.color = '#fca5a5';
        fb.textContent = `Verification failed: ${data.message || data.error}`;
        return;
      }
      fb.style.color = '#6ee7b7';
      fb.textContent = `✓ Live Google Gemini 3.5 Activated (${data.maskedKey})! Saved locally to gitignored .env. All new incidents now triage via real Gemini AI.`;
      el('inputGeminiKey').value = '';
      renderTopGatewayShield(data.state);
      setTimeout(() => el('keyDrawer').classList.add('hidden'), 2200);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify & Activate Live Gemini';
    }
  });

  // Preset stack-trace chips
  document.querySelectorAll('.ops-preset').forEach((chip) => {
    chip.addEventListener('click', () => {
      el('incService').value = chip.getAttribute('data-service') || 'payments-api';
      el('incDept').value = chip.getAttribute('data-dept') || 'sre-oncall';
      el('incSignal').value = chip.getAttribute('data-signal') || '';
    });
  });

  // Queue filters
  document.querySelectorAll('.filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      opsState.filter = btn.getAttribute('data-filter') || 'ALL';
      renderIncidentList();
    });
  });

  // Submit new incident for AI triage
  el('incidentForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = el('btnTriage');
    btn.disabled = true;
    btn.textContent = 'Triaging via FluxGate + Gemini...';

    try {
      const result = await createIncidentRequest({
        service: el('incService').value,
        departmentTenant: el('incDept').value,
        rawSignal: el('incSignal').value,
        bypassCache: el('incBypassCache').checked,
      });

      if (!result.ok) {
        showBanner(
          `FluxGate Guardrail Intercepted Request (HTTP ${result.status}): ${result.data.message || result.data.error}`,
          true
        );
        return;
      }

      const inc = result.data.incident;
      if (!opsState.incidents.some((x) => x.id === inc.id)) {
        opsState.incidents = [inc, ...opsState.incidents];
      }
      opsState.selectedId = inc.id;
      renderTopGatewayShield(result.data.state);
      renderIncidentList();
      renderSelectedIncident();

      const g = inc.gatewayMeta;
      showBanner(
        g.cacheType !== 'MISS'
          ? `Instant Triage via FluxGate ${g.cacheType} CACHE in ${g.latencyMs}ms ($0.00 Gemini spend, saved $${g.savedUsd.toFixed(5)})!`
          : `Triaged via ${g.liveMode ? 'LIVE Google Gemini' : 'Simulated Upstream'} (${g.provider}) in ${g.latencyMs}ms (${g.tokensUsed} tokens).`
      );
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run AI Incident Triage →';
    }
  });

  // Toggle Primary Gemini Outage right from OpsPulse to prove real-time model failover
  el('btnTogglePrimaryOutage').addEventListener('click', async () => {
    const btn = el('btnTogglePrimaryOutage');
    const id = btn.getAttribute('data-provider-id') || 'gemini-primary';
    const isDown = btn.getAttribute('data-down') === 'true';
    await fetch(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forcedOutage: !isDown }),
    });
    showBanner(
      !isDown
        ? 'Simulated Regional Outage on Primary (gemini-3.5-flash). Submit an uncached incident now to watch FluxGate automatically fail over to gemini-3.5-flash-lite!'
        : 'Primary Gemini 3.5 Flash restored to healthy status.'
    );
  });

  // Escalation Storm Simulator (1 Cold Live Gemini call + 1 Semantic Paraphrase + 1 Exact Duplicate)
  el('btnSimulateStorm').addEventListener('click', async () => {
    const btn = el('btnSimulateStorm');
    btn.disabled = true;
    btn.textContent = 'Running Storm...';
    showBanner(
      'Escalation Storm Started: PagerDuty Alert #1 (Live Gemini) → Customer Support Ticket #2 (Paraphrased) → Cron Retry #3 (Exact)...'
    );

    try {
      const r1 = await createIncidentRequest({
        service: 'payments-api',
        departmentTenant: 'sre-oncall',
        reporter: 'datadog-monitor@company.io',
        rawSignal:
          'Stripe checkout payment webhook timeout HTTP 504 during order charge confirmation',
        bypassCache: true,
      });

      const r2 = await createIncidentRequest({
        service: 'payments-api',
        departmentTenant: 'customer-support',
        reporter: 'tier1-desk@company.io',
        rawSignal:
          'Order charge confirmation failing with HTTP 504 timeout on Stripe payment checkout webhook',
      });

      const r3 = await createIncidentRequest({
        service: 'payments-api',
        departmentTenant: 'sre-oncall',
        reporter: 'alertmanager-retry@company.io',
        rawSignal:
          'Stripe checkout payment webhook timeout HTTP 504 during order charge confirmation',
      });

      for (const res of [r1, r2, r3]) {
        if (res.ok && res.data.incident) {
          const inc = res.data.incident;
          if (!opsState.incidents.some((x) => x.id === inc.id)) {
            opsState.incidents = [inc, ...opsState.incidents];
          }
          opsState.selectedId = inc.id;
          if (res.data.state) renderTopGatewayShield(res.data.state);
        }
      }

      renderIncidentList();
      renderSelectedIncident();

      const t1 = r1.data?.incident?.gatewayMeta?.latencyMs ?? '?';
      const t2 = r2.data?.incident?.gatewayMeta?.latencyMs ?? '?';
      const sim2 = r2.data?.incident?.gatewayMeta?.similarity ?? '?';
      showBanner(
        `Storm Absorbed! Ticket #1 triaged by Gemini in ${t1}ms → Paraphrased Support Ticket #2 deduplicated by FluxGate Semantic Cache (similarity=${sim2}) in ${t2}ms at $0.00 cost!`
      );
    } finally {
      btn.disabled = false;
      btn.textContent = '⚡ Simulate Escalation Storm (3 Tickets)';
    }
  });
});
