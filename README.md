# FluxGate — Resilient API & AI FinOps Gateway

**FluxGate** is a zero-dependency, self-hosted API & LLM Resilience Gateway built with native TypeScript and SQLite (`WAL` mode). It sits between client applications and expensive/flaky external APIs (such as OpenAI, Anthropic, or third-party microservices) to enforce **Token-Bucket Rate Limiting**, **Two-Tier Exact & Semantic Vector Caching**, **3-State Circuit Breaking with Automatic Multi-Provider Failover**, and **Real-Time FinOps Spend Guardrails**.

---

## Why FluxGate Matters (The Real Industry Problem)

Modern engineering teams face three acute production problems when integrating external APIs and LLMs:
1. **Runaway Cloud & Token Spend**: Duplicate or semantically identical user queries repeatedly invoke upstream endpoints ($0.01–$0.06/call) at 400–1200ms latency, and an infinite retry bug in a background worker can burn thousands of dollars overnight.
2. **Upstream Outages & Tail Latency**: Third-party AI/API providers regularly suffer regional `502`/`503` brownouts. Without a stateful circuit breaker, apps hang until timeout instead of failing fast to a healthy secondary provider.
3. **Noisy-Neighbor Abuse**: A single abusive tenant can starve shared upstream rate quotas unless isolated by per-tenant burst + sustained rate limiting.

FluxGate solves all three in a single lightweight proxy with **drop-in OpenAI SDK compatibility** (`POST /v1/chat/completions`) and a **Real-Time Control Plane & 1-Click Chaos Lab**.

---

## Architecture & Request Pipeline

```mermaid
flowchart LR
    Client["Client App / OpenAI SDK"] --> RL["01. Token Bucket\n(Per-Tenant Burst & RPM)"]
    RL -- "429 Retry-After" --> Client
    RL -- "Allowed" --> Cache["02. Two-Tier Cache\n(SHA-256 + 256-dim Cosine Vec)"]
    Cache -- "Hit (<2ms, $0)" --> Client
    Cache -- "Miss" --> Budget["03. FinOps Guard\n(Daily SQLite Spend Cap)"]
    Budget -- "402 Cap Reached" --> Client
    Budget -- "Within Cap" --> CB["04. Circuit Breaker FSM\n(CLOSED / OPEN / HALF_OPEN)"]
    CB -- "Primary Healthy" --> Primary["OpenAI Primary"]
    CB -- "Primary OPEN / 503" --> Fallback["Anthropic Failover"]
    Primary --> Store[("SQLite WAL\nTelemetry + SSE")]
    Fallback --> Store
```

---

## Core Systems Engineering Highlights

| Module | File | Implementation Details |
| :--- | :--- | :--- |
| **Token-Bucket Rate Limiter** | `src/core/rateLimiter.ts` | Continuous sub-millisecond token refill (`rate = RPM / 60000`), configurable burst capacity per tenant, stale bucket GC, and exact `Retry-After` / `X-RateLimit-*` headers. |
| **Two-Tier Semantic Cache** | `src/core/semanticCache.ts` | **Tier 1**: O(1) canonical SHA-256 exact lookup. **Tier 2**: Deterministic 256-dim L2-normalized signed feature-hashing vectorizer (stemmed tokens, order-invariant word pairs, and char 3-grams) with Cosine Similarity matching, LRU eviction, and TTL expiration. |
| **Circuit Breaker FSM** | `src/core/circuitBreaker.ts` | Full `CLOSED → OPEN → HALF_OPEN → CLOSED` state machine with rolling failure window, cooldown timer, and bounded single-probe concurrency gating in `HALF_OPEN`. |
| **FinOps Ledger & SQLite Store** | `src/storage/telemetryStore.ts` | Native `node:sqlite` in `WAL` mode tracking per-tenant daily spend, `p50`/`p95`/`p99` latencies, cache hit rates, and dollars saved. |
| **Real-Time Chaos Lab UI** | `public/` | Live Server-Sent Events (`/api/stream`) dashboard with 1-click simulations for Semantic Caching, Primary Provider Outages, Traffic Bursts (`429`), and Runaway Spend Loops (`402`). |

---

## Quick Start (Zero External Dependencies or API Keys Required)

**Prerequisites:** Node.js `>= 22.6` (tested on Node `v24.x`). No `npm install` or external database setup needed!

```bash
# 1. Run the automated unit & HTTP integration test suite
npm test

# 2. Start the FluxGate Gateway & Control Plane Dashboard
npm start
```

Open **`http://127.0.0.1:4000`** in your browser and click any of the **4 Chaos & Resilience Lab** scenarios to watch the gateway in action.

*(Optional: To forward to live OpenAI/Anthropic endpoints instead of the built-in upstream simulator, PATCH `/api/providers/openai-primary` with your `upstreamUrl` and `apiKey`.)*

---

## API Reference

### 1. Gateway Completion (`POST /v1/gateway/complete`)
```bash
curl -X POST http://127.0.0.1:4000/v1/gateway/complete \
  -H "Content-Type: application/json" \
  -d '{
    "tenantId": "acme-prod",
    "model": "gpt-4o",
    "prompt": "How do I reset my account password?"
  }'
```

### 2. Drop-In OpenAI SDK Endpoint (`POST /v1/chat/completions`)
Point any standard OpenAI client (`baseURL: "http://127.0.0.1:4000/v1"`) at FluxGate:
```bash
curl -X POST http://127.0.0.1:4000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "X-Tenant-Id: acme-prod" \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role": "user", "content": "Steps to reset password on my account"}]
  }'
```

### 3. Control Plane Endpoints
- `GET /api/health` — Liveness & uptime probe
- `GET /api/state` — Real-time p50/p95/p99 latency, FinOps savings, circuit states, and tenant buckets
- `GET /api/stream` — Server-Sent Events (SSE) live telemetry feed
- `PATCH /api/providers/:id` — Inject latency/outages or set live upstream URL & API key
- `PUT /api/tenants/:id` — Dynamically update tenant RPM, burst capacity, and daily USD budget cap

---

## Ready-to-Use Resume Bullet Points (SWE Intern)

- **FluxGate — Resilient API & AI FinOps Gateway (TypeScript, Node.js, SQLite WAL, SSE)**
  - Architected a multi-tenant API & OpenAI-compatible proxy implementing **Token-Bucket rate limiting**, **3-state Circuit Breaking (`CLOSED`/`OPEN`/`HALF_OPEN`)** with automatic multi-provider failover, and **daily FinOps spend guardrails**.
  - Engineered a zero-dependency **Two-Tier Response Cache** combining `O(1)` SHA-256 exact matching with a 256-dimensional L2-normalized feature-hashed cosine similarity engine, cutting repeat/paraphrased query latency from `~450ms` to `<2ms` and eliminating redundant upstream token costs.
  - Built a real-time observability control plane & chaos-engineering simulator over **Server-Sent Events (SSE)** and **SQLite (WAL)** tracking `p50`/`p95`/`p99` latencies, cache savings, and circuit transitions, backed by end-to-end automated integration tests.
