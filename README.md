# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for real-time food delivery dispatch, high-frequency rider GPS ingestion, live SSE tracking with dynamic ETA, signed idempotent payment webhooks, and grounded AI support.

## Live Deployment

- **Backend** (**API Base URL**): https://tomato-live-backend-production-1282d3ea.up.railway.app
- **Interactive Mission Control Dashboard:** https://tomato-live-backend-production-1282d3ea.up.railway.app/app
- **OpenAPI / Swagger Docs:** https://tomato-live-backend-production-1282d3ea.up.railway.app/docs
- **Health Check:** https://tomato-live-backend-production-1282d3ea.up.railway.app/health

> The React + Vite + Tailwind CSS v4 + Leaflet + Recharts frontend lives in [`frontend/`](./frontend) and is built into the production image served at `/app`.

### Quick Demo Walkthrough (on `/app`)

1. Click **`1. Seed 8 Riders`** — seeds 8 online riders (with automatic 20s heartbeats), 2 restaurants, and 1 customer.
2. Click **`2. Place Order`** — creates an order (`PLACED`) and opens a live SSE tracking stream. *(Click **`Replay Key`** to verify idempotency returns HTTP `200` with the same order ID.)*
3. Enter `whsec_aiopen_r2_test` in the `🔑` box → click **`3. Pay`** (or click **`Forged (401)`** first to verify tampered signatures are rejected). Order moves `PLACED → ACCEPTED`.
4. Click **`4. READY`** — enqueues async dispatch and surfaces the nearest rider's offer under **Active Offers**.
5. Click **`Fire 5× Concurrent`** — sends 5 parallel accepts proving **1 × `200 WINNER` and 4 × `409 BLOCKED`** (zero double-assignment).
6. Click **`Simulate Live Ride`** above the map — streams live GPS pings, trail polyline, ETA decay, and latency charts. Confirm **`5. PICKED_UP`** → **`6. DELIVERED`**, and test **`Grounded AI Support Copilot`** below.

### How Tomato Live Works (Simple Flow)

> Scroll down step by step, and click any **`▸`** arrow to expand the details clearly.

<details>
<summary><strong>1. Customer Places Order</strong> — duplicates blocked automatically</summary>
<br/>

Calls `POST /api/orders` with an `Idempotency-Key` header. If the network retries the same key, the backend returns the **exact same order (`HTTP 200`)** instead of creating a duplicate. Status starts at **`PLACED`**.

</details>

<p align="center"><strong>↓</strong></p>

<details>
<summary><strong>2. Payment Confirmed</strong> — fake or repeated payments rejected</summary>
<br/>

A signed webhook hits `POST /api/payments/webhook` with `X-Signature: t=<unix>,v1=<HMAC-SHA256>`. Forged or replayed (>300s old) events are rejected with **`HTTP 401`**. Duplicates are safely ignored. Valid payment automatically moves the order **`PLACED → ACCEPTED`**.

</details>

<p align="center"><strong>↓</strong></p>

<details>
<summary><strong>3. Restaurant Accepts &amp; Marks Food READY</strong> — triggers background dispatch</summary>
<br/>

When cooking finishes, the restaurant calls `POST /api/orders/:id/status` with `{"status": "READY"}`. The HTTP request returns right away while an **async background queue** finds the nearest free rider (with surge &amp; 2-order batching awareness).

</details>

<p align="center"><strong>↓</strong></p>

<details>
<summary><strong>4. Nearest Free Rider Offered (30s Limit)</strong> — auto moves to next rider</summary>
<br/>

The closest online rider with free capacity receives an offer that expires in **30 seconds**. If they reject or don't respond, a 2s background reaper marks it `EXPIRED` and automatically offers the next nearest rider.

</details>

<p align="center"><strong>↓</strong></p>

<details>
<summary><strong>5. Rider Accepts Safely</strong> — zero double-assignment</summary>
<br/>

Even if **5 accept requests** arrive at the exact same millisecond, a PostgreSQL transaction (`Offer → Order → Rider` lock order) plus DB `UNIQUE` and `CHECK` constraints let strictly **1 winner (`HTTP 200`)** claim the order and reject the other 4 with **`HTTP 409`**.

</details>

<p align="center"><strong>↓</strong></p>

<details>
<summary><strong>6. Live Tracking &amp; Dynamic ETA</strong> — map moves in real time</summary>
<br/>

Riders ping GPS every 5s into an O(1) spatial grid (silent >60s riders go offline). Customers subscribe via SSE (`GET /api/orders/:id/track`) and see live status, rider coordinates, and updating `eta_seconds` immediately.

</details>

<p align="center"><strong>↓</strong></p>

<details>
<summary><strong>7. Rider Picks Up Food</strong> — status moves to PICKED_UP</summary>
<br/>

After reaching the restaurant, the rider confirms `PICKED_UP` (`READY → PICKED_UP`). Illegal skips or reverse jumps are blocked with **`HTTP 409`**.

</details>

<p align="center"><strong>↓</strong></p>

<details>
<summary><strong>8. Food Delivered</strong> — status moves to DELIVERED &amp; rider is freed</summary>
<br/>

The rider confirms `DELIVERED` (`PICKED_UP → DELIVERED`), which atomically decrements `active_order_count` so the rider can immediately take new orders.

</details>

<p align="center"><strong>↕</strong></p>

<details>
<summary><strong>AI Support Chat (Anytime)</strong> — grounded in real order data, never guesses</summary>
<br/>

At any step, `POST /api/support/ask` runs 4 real read-only tools (`get_order_details`, `get_order_timeline`, `get_rider_location_and_eta`, `classify_delay_reason`) to give a short, accurate answer and classify delays for ops (`GET /api/ops/delays`).

</details>

<details>
<summary><strong>Full Technical Architecture Flowchart (click to expand)</strong></summary>

```mermaid
flowchart TD
    subgraph S0["0. Entry, Security & Observability"]
        CLI["Clients / Eval Harness / Simulator (scripts/simulator.ts)"]
        UI["React Mission Control UI (/app) & Swagger Docs (/docs)"]
        RL["Tiered Rate Limiter + Helmet + CORS"]
        AUTH["JWT Auth (CUSTOMER / RESTAURANT / RIDER / ADMIN) + Zod Validation"]
        ERR["Consistent Error Format (code, message, details, request_id)"]
        CLI --> RL
        UI --> RL
        RL --> AUTH
        AUTH -->|"401 / 403 / 400"| ERR
    end

    subgraph S1["1. Actors & Idempotent Order Creation (M1, M2, Bonus)"]
        AUTH -->|"POST /api/eval/actors (env-gated)"| SEED["Seed Riders, Restaurants & Customer (JWT)"]
        AUTH -->|"POST /api/orders + Idempotency-Key"| IDEM{"Key Already Exists?"}
        IDEM -->|"Yes"| REPLAY["Return Same Order (HTTP 200)"]
        IDEM -->|"No"| SURGE["Surge Engine: Demand/Supply Multiplier & Radius"]
        SURGE --> ORD["Create Order: PLACED (total, subtotal, surge)"]
    end

    subgraph S2["2. Signed Payment Webhook (M6)"]
        ORD --> WH["POST /api/payments/webhook (Raw Body)"]
        WH --> SIG{"HMAC-SHA256 + 300s Replay Window Valid?"}
        SIG -->|"No"| WH401["Reject HTTP 401"]
        SIG -->|"Yes"| DUP{"event_id Duplicate?"}
        DUP -->|"Yes"| WHDUP["Ignore Safely (HTTP 200 duplicate:true)"]
        DUP -->|"No"| PAID["Mark PAID & Auto-Transition PLACED to ACCEPTED"]
    end

    subgraph S3["3. Async Dispatch Queue & Race Safety (M4, Bonus)"]
        PAID -->|"Restaurant: POST /status READY"| READY["Commit READY + Enqueue Job (Async)"]
        READY --> Q["Dispatch Queue (8 Workers, Retries + Backoff)"]
        Q --> GEO["Spatial Grid (~1.1km Buckets) + Surge Radius + 2-Order Batching Bonus"]
        GEO --> FOUND{"Eligible Rider Found?"}
        FOUND -->|"No"| RETRY["SSE: SEARCHING + Retry (or FAILED)"]
        FOUND -->|"Yes"| OFFER["Create Offer (30s TTL) + SSE: OFFERED"]
        OFFER --> RESP{"Rider Response / Timeout"}
        RESP -->|"Silent > 30s or Reject"| REAP["2s Reaper: EXPIRED & Re-Dispatch Next Rider"]
        REAP --> Q
        RESP -->|"Concurrent Accept Requests"| TX["PG Txn (Fixed Lock: Offer -> Order -> Rider)"]
        TX --> WIN["1st Request: HTTP 200 ASSIGNED + DB UNIQUE Lock + CHECK 0<=active<=capacity"]
        TX --> LOSE["Competing Requests: HTTP 409 CONFLICT"]
    end

    subgraph S4["4. Live Location, Tracking, Delivery & Cancel (M2, M3, M5)"]
        WIN --> PING["Rider GPS Pings (every 5s)"]
        PING --> GRID["O(1) Spatial Grid Update + 5s Write-Behind DB Flush"]
        PING --> OFF["Silent > 60s? 5s Reaper Marks Offline"]
        GRID --> SSE["SSE /api/orders/:id/track (snapshot / status / dispatch / location + ETA)"]
        WIN -->|"Rider: PICKED_UP"| PU["Status: PICKED_UP"]
        PU -->|"Rider: DELIVERED"| DEL["Status: DELIVERED + Release Rider Capacity"]
        ORD -->|"Legal Cancel"| CXL["Status: CANCELLED (Release Rider + Cancel Offers)"]
        PAID -->|"Legal Cancel"| CXL
        READY -->|"Restaurant/Admin Cancel"| CXL
        PU -->|"Illegal Jump / Post-Pickup Cancel"| ILL["Blocked: HTTP 409 INVALID_TRANSITION"]
    end

    subgraph S5["5. Grounded AI Support & Ops (M7)"]
        ASK["POST /api/support/ask"] --> TOOLS["4 Real Tools: Order + Timeline + Rider ETA + Delay Classifier"]
        TOOLS --> ANS["Grounded Answer (Exact Status, Optional Gemini/OpenAI)"]
        TOOLS --> OPS["Ops Endpoints: GET /api/ops/delays & GET /api/ops/metrics"]
    end

    ORD -.-> ASK
    PAID -.-> ASK
    OFFER -.-> ASK
    PU -.-> ASK
    DEL -.-> ASK
```

</details>

```
HTTP API (Express 5 + Zod + JWT)
 ├── Order API (idempotent create, strict state machine)
 ├── Async Dispatch Queue (background workers, NEVER in HTTP handler)
 │    ├── Nearest-rider spatial lookup + batching bonus
 │    ├── Surge-aware dynamic radius & multiplier
 │    └── 30s offer timeout reaper -> auto re-dispatch
 ├── Location Store (O(1) spatial grid index + write-behind DB flush + 60s offline reaper)
 ├── Realtime Hub (Server-Sent Events per order_id + rider→order fan-out)
 ├── Payment Webhook (raw body HMAC-SHA256 + replay window + idempotent event table)
 └── AI Support (real read-only tool calls -> grounded status + ops delay classifier)
        │
        ▼
PostgreSQL (Prisma 7 + @prisma/adapter-pg)
 + Partial UNIQUE index: at most 1 ACCEPTED offer per order
 + CHECK constraint: 0 <= active_order_count <= capacity
```

## Required Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/auth/register` | Public | Register customer / restaurant / rider |
| `POST` | `/api/auth/login` | Public | Login and receive JWT |
| `POST` | `/api/orders` | Customer / Admin | Create order (`Idempotency-Key` header required) |
| `GET` | `/api/orders/:id` | Scoped | Get order JSON (`id`, `status`, `total`, `eta_seconds`, `rider_location`) |
| `POST` | `/api/orders/:id/status` | Scoped | Legal state machine transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus `CANCELLED`) |
| `GET` | `/api/orders/:id/track` | Scoped | SSE live tracking stream (`snapshot`, `status`, `dispatch`, `location` + ETA) |
| `POST` | `/api/riders/:id/location` | Rider / Admin | High-frequency GPS ping ingestion (every 5s) |
| `GET` | `/api/riders/:id/offers` | Rider / Admin | Active pending offers (`{ offers: [{ offer_id, order_id, ... }] }`) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Rider / Admin | Atomic offer accept (30s TTL, zero double-assignment, capacity guard) |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | Rider / Admin | Reject offer and immediately re-dispatch |
| `POST` | `/api/payments/webhook` | HMAC-SHA256 | Signed payment webhook (`X-Signature: t=<ts>,v1=<hex>`) |
| `POST` | `/api/support/ask` | Scoped | Grounded AI support backed by live tool calls |
| `GET` | `/api/ops/delays` | Admin | Classified delay report across active orders |
| `GET` | `/api/ops/metrics` | Admin | Surge, dispatch queue, location store, SSE metrics |
| `POST` | `/api/eval/actors` | Env flag | Seed actors (`ENABLE_EVAL_HOOKS=true`) |
| `GET` | `/docs` | Public | Interactive OpenAPI 3.0 Swagger UI |
| `GET` | `/health` | Public | Health check & subsystem telemetry |

## Concurrency & Correctness Guarantees

1. **Zero double assignment (Walkthrough Q1)**:
   - Inside a single PostgreSQL transaction, `acceptOffer` runs conditional `UPDATE`s in fixed lock order (`dispatch_offers` → `orders` → `riders`).
   - `UPDATE orders SET rider_id = $1 WHERE id = $2 AND status = 'READY' AND rider_id IS NULL` ensures at most **one** rider wins.
   - `UPDATE riders SET active_order_count = active_order_count + 1 WHERE id = $1 AND active_order_count < capacity` prevents exceeding rider capacity.
   - Backed at the database layer by `prisma/constraints.sql` (partial `UNIQUE` index on `dispatch_offers(order_id) WHERE status = 'ACCEPTED'` and `CHECK (active_order_count >= 0 AND active_order_count <= capacity)`).

2. **Late offer acceptance after 30s timeout (Walkthrough Q2)**:
   - Every offer stores `expires_at = NOW() + 30s`.
   - Accepting checks `status = 'PENDING' AND expires_at > NOW()` atomically. Expired offers return `409 OFFER_EXPIRED`, are marked `EXPIRED`, and trigger immediate re-dispatch.
   - A 2-second background reaper also proactively expires stale offers and queues the next-nearest rider.

3. **Scaling location writes (Walkthrough Q3)**:
   - GPS pings hit an O(1) in-memory spatial grid index (~1.1 km buckets) instead of executing a DB write on every 5-second ping.
   - Dirty coordinates flush asynchronously to PostgreSQL in chunked write-behind batches (every 5s).
   - Riders silent > 60s are evicted lazily on read and marked `is_online = false` by a 5s reaper.
   - The `LocationStore` interface is cleanly isolated so Redis GEO (`GEOADD`/`GEOSEARCH`) can replace it in multi-node deployments.

## Realtime Tracking Channel (SSE)

Connect via `GET /api/orders/:id/track` with `Authorization: Bearer <jwt>` (or `?token=<jwt>` for browser `EventSource`):
- `event: snapshot` — initial order state, restaurant/dropoff coordinates, rider location, ETA
- `event: status` — order lifecycle transition updates
- `event: dispatch` — offer sent / rider assigned updates
- `event: location` — live rider GPS coordinates, distance to next stop, and updated `eta_seconds`

## Bonus Features Included

- **Order Batching**: Riders with `capacity >= 2` and 1 active order receive a dispatch scoring bonus when a second `READY` order shares a nearby restaurant (≤ 1.5 km) and similar dropoff/bearing (≤ 2.5 km or ≤ 60°).
- **Surge-Aware Assignment**: Dynamically computes `demand_supply_ratio` to apply a bounded surge multiplier and widen dispatch search radii during peaks.
- **Rate Limiting**: Tiered `express-rate-limit` protecting auth and general endpoints without throttling high-frequency rider GPS pings.

## Local Setup

```bash
cp .env.example .env
# Fill in DATABASE_URL, JWT_SECRET, PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test, ENABLE_EVAL_HOOKS=true
npm install
npm run db:push
npm run db:constraints
npm run dev
```

Open `http://localhost:3000/docs` for Swagger UI.

## Tests & Simulator

```bash
# Unit tests (no DB required)
npm test

# End-to-end & parallel dispatch race integration tests (server must be running)
npm run test:integration

# Load simulator: 200 orders & 100 moving riders
npm run simulate
```

## Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | required | PostgreSQL connection string |
| `JWT_SECRET` | dev fallback | JWT signing secret |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook secret |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay protection window |
| `ENABLE_EVAL_HOOKS` | `false` | Enables `POST /api/eval/actors` |
| `DISPATCH_OFFER_TTL_SECONDS` | `30` | Rider offer acceptance window |
| `RIDER_OFFLINE_AFTER_SECONDS` | `60` | Silence cutoff before offline |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | optional | Optional LLM phrasing for AI support (falls back to grounded tool-calling engine) |


## Author
Name: G V Chaitanya Krishna
