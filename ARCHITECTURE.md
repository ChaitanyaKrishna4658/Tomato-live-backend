# Tomato Live — Architecture

## High-Level Design

Tomato Live is a single-deployable modular backend (Node.js 22, Express 5, TypeScript, Prisma 7, PostgreSQL) paired with an interactive React + Vite + Tailwind + Leaflet + Recharts Mission Control dashboard served at `/app`.

![Tomato Live End-to-End Flow](./docs/flow.svg)

```text
Clients / Eval Harness / Simulator / React UI (/app)
  │
  ▼
Express 5 API (Helmet, CORS, Tiered Rate Limiter, Request ID)
  ├── Auth & Roles         (src/lib/auth.ts, src/modules/auth/)
  ├── Orders & State       (src/lib/state-machine.ts, src/modules/orders/)
  ├── Payment Webhook      (src/lib/webhook-signature.ts, src/modules/payments/)
  ├── Async Dispatch Queue (src/modules/dispatch/dispatch.queue.ts)
  ├── Dispatch Worker      (src/modules/dispatch/dispatch.service.ts)
  ├── Location Store       (src/modules/locations/location.store.ts)
  ├── Realtime SSE Hub     (src/modules/realtime/realtime.hub.ts)
  ├── Surge Service        (src/modules/surge/surge.service.ts)
  └── Grounded AI Support  (src/modules/support/)
  │
  ▼
PostgreSQL (Neon) + prisma/constraints.sql
```

## Key Engineering Decisions

### 1. Preventing Double Assignment & Capacity Violations
- **Never inside HTTP:** Transitioning an order to `READY` commits to PostgreSQL and immediately enqueues a job onto `dispatchQueue` (`setImmediate`, 8 concurrent workers, retry with exponential backoff).
- **Fixed lock order:** Every offer accept runs inside a single PostgreSQL transaction acquiring locks in the order **`dispatch_offers` → `orders` → `riders`** to eliminate deadlocks.
- **Conditional atomic updates:**
  1. `dispatch_offers`: `WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > NOW()`
  2. `orders`: `WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`
  3. `riders`: `UPDATE riders SET active_order_count = active_order_count + 1 WHERE id = $1 AND active_order_count < capacity`
- **Database safety net (`prisma/constraints.sql`):**
  - Partial `UNIQUE` index: `UNIQUE(order_id) WHERE status = 'ACCEPTED'` on `dispatch_offers`.
  - `CHECK (active_order_count >= 0 AND active_order_count <= capacity)` on `riders`.

### 2. Late Offer Acceptance (30-Second Timeout)
- Every offer records `expires_at = NOW() + 30s`.
- **Lazy check on accept:** If a rider accepts at second 31, the conditional update matches 0 rows, marks the offer `EXPIRED`, queues `REDISPATCH_ORDER` for the next-nearest rider, and returns **`409 OFFER_EXPIRED`**.
- **Proactive reaper:** A 2-second background reaper expires stale `PENDING` offers even if the rider never responds and excludes previously-offered riders in the current cycle.

### 3. Scaling High-Frequency Rider Location Writes
- At 50,000 orders/day with GPS pings every 5 seconds, writing every tick straight to PostgreSQL causes unnecessary write amplification.
- `LocationStore` uses an **O(1) in-memory spatial grid index** (~1.1 km buckets: `floor(lat/0.01):floor(lng/0.01)`).
- Nearest-rider radius queries scan only overlapping grid buckets and sort by Haversine distance.
- Dirty locations flush asynchronously to PostgreSQL in chunked write-behind batches every 5 seconds so restarts hydrate cleanly.
- Riders silent for **> 60 seconds** are evicted lazily on read and marked `is_online = false` by a 5-second background reaper.

### 4. Order State Machine & Idempotency
- Legal transitions: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus cancellation rules (`CANCELLED` allowed on `PLACED`/`ACCEPTED`/`READY`, blocked for customers once `READY`, blocked after `PICKED_UP`).
- `POST /api/orders` requires `Idempotency-Key`, backed by a `UNIQUE` column in `orders` and concurrent `P2002` conflict replay returning `HTTP 200` with the same order.
- `POST /api/payments/webhook` mounts `express.raw()` before `express.json()`, verifies HMAC-SHA256 using `crypto.timingSafeEqual`, enforces a 300-second replay window, deduplicates by `UNIQUE event_id`, and only transitions `PLACED → ACCEPTED` after verified `payment.succeeded`.

### 5. Realtime Tracking & Dynamic ETA
- `GET /api/orders/:id/track` streams Server-Sent Events (`snapshot`, `status`, `dispatch`, `location`) with 15-second keepalive comments.
- `realtimeHub` maintains a `rider_id → Set<order_id>` index so each incoming GPS ping fans out updated coordinates, distance, and recalculated road-factored Haversine ETA in O(active orders of that rider).

### 6. Grounded AI Support & Ops Delays
- `POST /api/support/ask` always executes 4 real read-only tools first (`get_order_details`, `get_order_timeline`, `get_rider_location_and_eta`, `classify_delay_reason`).
- Responses are strictly grounded in real database/location state (never inventing a status), with optional Gemini/OpenAI phrasing and a deterministic fallback engine when no LLM key is configured.
- `GET /api/ops/delays` aggregates delay classifications across active orders.

### 7. Bonus Features
- **Order Batching:** Riders with `capacity >= 2` and 1 active order receive a 0.75 km dispatch score bonus when a second `READY` order shares a nearby restaurant (≤ 1.5 km) and similar dropoff/bearing (≤ 2.5 km or ≤ 60°), linked by `batch_group_id`.
- **Surge-Aware Assignment:** Computes live `demand_supply_ratio` (`NORMAL` 1.0× to `PEAK` 1.75×) and widens dispatch search radius up to 15 km.
- **Tiered Rate Limiting:** `express-rate-limit` (60/min auth, 3000/min general API, skipping high-frequency `/location` pings, `/track` SSE, and `/eval/*`).

## Scaling Roadmap (Next Steps)
1. **Multi-node horizontal scaling:** Replace the in-memory `LocationStore` with **Redis GEO** (`GEOADD`/`GEOSEARCH` + TTL keys) and move `dispatchQueue` to **BullMQ / Redis** or SQS.
2. **Database co-location:** Deploy API compute in the same cloud region as PostgreSQL (`ap-southeast-1`) to eliminate cross-region round-trip latency.
3. **Observability & testing:** Add Prometheus metrics, OpenTelemetry tracing, and scheduled full 300-order/100-rider load CI runs.
4. **Realtime at scale:** Back `realtimeHub` with Redis Pub/Sub so SSE clients connected to any API instance receive live rider updates.
