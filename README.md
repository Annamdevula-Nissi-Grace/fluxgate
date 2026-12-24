# FluxGate + OpsPulse — Real-Time Enterprise AI Resilience Gateway & SRE Incident Platform

An end-to-end production system combining:
1. **FluxGate (`/`)** — A zero-dependency TypeScript & SQLite (`WAL`) **AI & API Resilience Gateway** implementing **Token-Bucket Rate Limiting**, **Two-Tier Exact + 256-dim Semantic Vector Caching**, **3-State Circuit Breaking with Real-Time Multi-Model Failover (`gemini-2.5-flash` → `gemini-2.5-flash-lite`)**, and **FinOps Daily Spend Guardrails**.
2. **OpsPulse (`/app`)** — A real B2B **Enterprise SRE Incident Triage & Escalation Command Center** built *on top of FluxGate* and **Live Google Gemini 2.5**. Engineers and Support teams ingest live production stack traces and customer outage tickets to generate structured Root-Cause Analysis (RCA), CLI/SQL Remediation Runbooks, Customer Status Updates, and Blameless Postmortems—while FluxGate deduplicates storm alerts in `<2ms` at `$0.00` token cost and fails over seamlessly during model brownouts.

---

## Real-World Enterprise Problem Solved

During a production incident at a SaaS company (e.g., a Stripe `504` checkout timeout or Postgres connection pool exhaustion):
- **Escalation Storms Burn AI Quota**: Monitoring alerts, on-call engineers, and dozens of customer support tickets hit the AI triage pipeline simultaneously with slightly differently worded descriptions of the *same* outage. FluxGate's **Semantic Vector Cache** answers paraphrased escalations in `<2ms` for `$0.00`.
- **LLM Brownouts During Critical Incidents**: If the primary model (`gemini-2.5-flash`) experiences regional `503`/`429` degradation, FluxGate's **Circuit Breaker FSM** trips `CLOSED → OPEN` and automatically routes OpsPulse triage to **`gemini-2.5-flash-lite`** with zero downtime.
- **Department Quota & FinOps Isolation**: Multi-tenant Token Buckets and Daily USD Spend Caps ensure a noisy webhook bot (`startup-free`) can never starve `sre-oncall` production triage.

---

## System Architecture

```mermaid
flowchart LR
    Ops["OpsPulse Enterprise App\n(/app · SRE & Support Triage)"] --> RL["01. Token Bucket\n(Per-Dept Burst & RPM)"]
    SDK["External Clients / OpenAI SDK\n(/v1/chat/completions)"] --> RL
    RL -- "429 Retry-After" --> Ops
    RL -- "Allowed" --> Cache["02. Two-Tier Cache\n(SHA-256 + 256-dim Cosine Vec)"]
    Cache -- "Hit (<2ms, $0)" --> Ops
    Cache -- "Miss" --> Budget["03. FinOps Guard\n(Daily SQLite Spend Cap)"]
    Budget -- "402 Cap Reached" --> Ops
    Budget -- "Within Cap" --> CB["04. Circuit Breaker FSM\n(CLOSED / OPEN / HALF_OPEN)"]
    CB -- "Primary Healthy" --> G1["Google Gemini 2.5 Flash\n(Live REST v1beta)"]
    CB -- "Primary OPEN / 503" --> G2["Google Gemini 2.5 Flash-Lite\n(Live Failover Model)"]
    G1 --> DB[("SQLite WAL\nIncidents + Telemetry + SSE")]
    G2 --> DB
```

---

## Quick Start (Live Google Gemini 2.5 in 30 Seconds)

**Prerequisites:** Node.js `>= 22.6` (tested on Node `v24.x`). Zero runtime dependencies (uses `@types/node` + `typescript` for strict IDE typechecking).

```bash
# 1. Install dev type definitions & run strict TypeScript check + all 10 unit/HTTP tests
npm install
npm run typecheck
npm test

# 2. Start OpsPulse + FluxGate on port 4000
npm start
```

1. Open **OpsPulse Enterprise App**: **`http://127.0.0.1:4000/app`**
2. Click **`Connect Live Gemini API Key`** in the top bar and paste your key from [Google AI Studio](https://aistudio.google.com/apikey) (or set `GEMINI_API_KEY=...` in `.env` — gitignored so your secret is never committed!).
3. Try the real-time enterprise workflows:
   - Paste any stack trace (or click a preset like **Postgres Pool Exhausted** / **K8s OOMKilled**) → Watch **Live Gemini 2.5 Flash** return structured JSON RCA, terminal runbook commands, and customer comms.
   - Click **`⚡ Simulate Escalation Storm (3 Tickets)`** → Watch Alert #1 triage via live Gemini (`~1.4s`) while Support Ticket #2 (paraphrased!) hits **FluxGate Semantic Cache in `<2ms` for `$0.00`**.
   - Click **`Simulate Primary Gemini Outage`** and submit a new incident → Watch FluxGate trip the `gemini-2.5-flash` circuit breaker and fail over live to **`gemini-2.5-flash-lite`**.
   - Switch to **`FluxGate Gateway Control Plane`** (`http://127.0.0.1:4000/`) at any time via the top navigation bar to inspect `p50`/`p95` latencies, token buckets, similarity threshold sliders, and the live SSE telemetry stream.

---

## Key Code Modules

| Layer | File | Engineering Highlights |
| :--- | :--- | :--- |
| **OpsPulse Enterprise Backend** | `src/opspulse/incidentService.ts` | SQLite-backed incident lifecycle (`OPEN`/`MITIGATED`/`RESOLVED`), structured Gemini JSON schema triage, instruction-decoupled semantic prompts (zero template pollution), and AI Blameless Postmortem generation. |
| **OpsPulse Enterprise Web UI** | `public/opspulse.html`, `public/opspulse.js` | Master-detail SRE command workspace, 1-click escalation-storm simulator, live Gemini key verification drawer, and per-incident FluxGate telemetry receipts. |
| **Live Gemini 2.5 Router** | `src/providers/upstreamRouter.ts` | Direct Google `generativelanguage.googleapis.com/v1beta` integration extracting real `usageMetadata` token counts, multi-model failover (`gemini-2.5-flash` → `gemini-2.5-flash-lite`), and chaos outage injection. |
| **Two-Tier Semantic Cache** | `src/core/semanticCache.ts` | `O(1)` SHA-256 exact tier + 256-dim L2-normalized signed feature-hashing cosine similarity tier with LRU eviction and TTL expiration. |
| **Token Bucket & Circuit FSM** | `src/core/rateLimiter.ts`, `src/core/circuitBreaker.ts` | Continuous sub-millisecond token refill (`HTTP 429`) and 3-state `CLOSED`/`OPEN`/`HALF_OPEN` circuit breaker with single-probe gating. |

---

## Ready-to-Use Resume Bullet Points (SWE Intern)

- **FluxGate & OpsPulse — Real-Time AI Resilience Gateway & SRE Incident Triage Platform (TypeScript, Node.js, Google Gemini 2.5 API, SQLite WAL, SSE)**
  - Built an enterprise SRE incident triage & runbook automation platform (**OpsPulse**) powered by **Google Gemini 2.5** and protected by a custom multi-tenant AI Gateway (**FluxGate**) enforcing Token-Bucket rate limiting and daily FinOps spend caps.
  - Engineered an instruction-decoupled **Two-Tier Exact & 256-dim Cosine Semantic Cache** with LRU/TTL eviction to deduplicate paraphrased production alert storms, slashing repeat incident triage latency from `~1,400ms` to `<2ms` and reducing duplicate LLM token spend to `$0`.
  - Implemented a **3-State Circuit Breaker (`CLOSED`/`OPEN`/`HALF_OPEN`)** with automatic live failover from `gemini-2.5-flash` to `gemini-2.5-flash-lite` and real-time **Server-Sent Events (SSE)** observability across `p50`/`p95` latencies, verified by automated unit and HTTP integration tests in GitHub Actions CI.
