# Tomato Live — Architecture

## 1. System Architecture Diagram

```
  Customers / Restaurants / Riders / Eval Simulator
                 │                 │
         HTTP/JSON (JWT)      SSE (GET /track)
                 ▼                 ▼
┌─────────────────────────────────────────────────────────────┐
│ Fastify API Server (src/app.ts, src/server.ts)              │
│  ├─ Auth & RBAC (src/plugins/auth.ts)                       │
│  ├─ Orders & State Machine (src/modules/orders/)            │
│  ├─ Rider Location Ingest (src/modules/riders/)             │
│  ├─ Dispatch Offers API (src/modules/dispatch/routes.ts)    │
│  ├─ SSE Tracking Gateway (src/modules/tracking/routes.ts)   │
│  ├─ Payment Webhook (src/modules/payments/)                 │
│  ├─ AI Support Tool-Caller (src/modules/support/)           │
│  └─ OpenAPI (/docs) & Test Console (/demo)                  │
└──────┬──────────────────────┬───────────────────────┬───────┘
       │ Enqueue READY        │ GEOADD / ZADD /       │ ACID Tx
       │ & 30s Timeouts       │ PubSub                │ (FOR UPDATE)
       ▼                      ▼                       ▼
┌──────────────┐      ┌────────────────┐      ┌───────────────┐
│ BullMQ Queue │      │     Redis      │      │  PostgreSQL   │
│ & Worker     │─────▶│ • riders:geo   │      │  (Source of   │
│ (dispatch /  │      │ • riders:last_ │      │   Truth)      │
│  timeouts)   │      │   seen         │      │               │
│              │      │ • rider:meta   │      │               │
│              │      │ • order:*:evts │      │               │
└──────────────┘      └────────────────┘      └───────────────┘
```

## 2. Data Model

### PostgreSQL (`src/db/schema.sql`)

| Table | Purpose | Key Columns & Constraints |
| :--- | :--- | :--- |
| `users` | Customers, restaurants, riders, admins | `id` (UUID PK), `role`, `lat`, `lng`, `capacity`, `active_order_count` (`CHECK >= 0 AND <= capacity`), `is_online` |
| `orders` | Order lifecycle & coordinates | `id` (UUID PK), `customer_id`, `restaurant_id`, `rider_id`, `status` (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` / `CANCELLED`), `total`, `pickup_lat/lng`, `delivery_lat/lng` |
| `order_events` | Immutable audit timeline (used by AI Support) | `id` (BIGSERIAL PK), `order_id`, `event_type`, `from_status`, `to_status`, `actor_id`, `metadata` (JSONB) |
| `dispatch_offers` | Rider assignment offers with 30s TTL | `id` (UUID PK), `order_id`, `rider_id`, `status` (`PENDING`, `ACCEPTED`, `EXPIRED`, `CANCELLED`), `expires_at` |
| `idempotency_keys` | Idempotent `POST /api/orders` responses | PK `(customer_id, idempotency_key)`, `request_hash`, `response_status`, `response_body` |
| `payment_events` | Idempotent webhook deduplication | `id` (TEXT PK = webhook event ID), `order_id`, `event_type`, `amount`, `raw_payload` |

### Redis (`src/redis/index.ts`)

| Key | Type | Purpose |
| :--- | :--- | :--- |
| `riders:geo` | Geo Set | Live `(lng, lat)` index for `GEOSEARCH` nearest-rider queries |
| `riders:last_seen` | Sorted Set | `timestamp_ms` score per rider for 60s offline filtering & 10s sweep |
| `rider:meta:{id}` | Hash | Latest `{ lat, lng, updated_at }` for fast ETA calculation |
| `order:{id}:events` | Pub/Sub | Real-time `status`, `rider_assigned`, and `location` fan-out to SSE clients |
| `tomato-dispatch` | BullMQ | Async `dispatch-order` jobs and 30s delayed `offer-timeout` jobs |

## 3. Key Trade-Offs

1. **Redis GEO + ZSET vs. PostgreSQL for 5-second location pings:**
   - *Choice:* Write all 5s pings exclusively to Redis in a single pipeline (`GEOADD` + `ZADD` + `HSET`), updating Postgres only when a rider goes offline (`> 60s` silent).
   - *Trade-off:* Slight risk of losing up to 5s of ephemeral GPS coordinates on Redis restart, in exchange for `O(log N)` in-memory writes and zero Postgres row-lock/IOPS contention at scale.
2. **PostgreSQL `FOR UPDATE` row locks vs. Redis distributed locks for offer acceptance:**
   - *Choice:* Enforce single-rider assignment and rider capacity inside a single Postgres transaction (`SELECT ... FOR UPDATE` on `dispatch_offers` and `orders`, plus `UPDATE users ... WHERE active_order_count < capacity`).
   - *Trade-off:* Slightly higher latency (~2–5 ms) per accept than an in-memory lock, but provides strict ACID guarantees against split-brain or lock-expiry bugs—double assignment and over-capacity are impossible.
3. **BullMQ delayed jobs vs. cron polling for 30s offer timeouts:**
   - *Choice:* Schedule a delayed `offer-timeout` job at `offer_ttl = 30s` when an offer is created.
   - *Trade-off:* Requires Redis persistence, but triggers re-dispatch immediately at 30s without wasting DB polling queries.
4. **Server-Sent Events (SSE) vs. WebSockets for live tracking:**
   - *Choice:* SSE (`GET /api/orders/:id/track`) backed by Redis Pub/Sub.
   - *Trade-off:* One-way server-to-client stream (riders already push locations via HTTP `POST`), which works natively over standard HTTP/1.1 & HTTP/2 proxies without WebSocket upgrade complexity.
5. **Modular monolith (`RUN_WORKER_IN_API=true`) vs. separate microservices:**
   - *Choice:* Cleanly separated modules (`orders`, `riders`, `dispatch`, `tracking`, `payments`, `support`) runnable as a single deployable or split into `server.ts` + `worker.ts`.
   - *Trade-off:* Easy to deploy on a single free-tier instance while keeping the dispatch worker decoupled from HTTP request threads via BullMQ.
6. **Haversine + 1.3x road detour factor vs. external routing APIs:**
   - *Choice:* In-memory Haversine distance (`src/utils/geo.ts`) for both ETA and 2-order route batching (`maxDetourKm = 2.5`).
   - *Trade-off:* Approximates city road geometry instead of live traffic, but guarantees sub-millisecond dispatch decisions with zero external API rate limits or latency spikes during 300-order bursts.
