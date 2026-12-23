# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for real-time food delivery dispatch, rider location ingestion, SSE live tracking with dynamic ETA, signed payment webhooks, and grounded AI order support.

## Architecture

```
HTTP / SSE Clients
       │
       ▼
┌──────────────────────────────────────────────────────────┐
│ Fastify API Server (src/app.ts)                          │
│  ├─ Auth & RBAC (JWT)      ├─ Eval Hooks (/api/eval/*)   │
│  ├─ Orders & State Machine ├─ Payments Webhook           │
│  ├─ Rider Location Ingest  ├─ AI Support (/support/ask)  │
│  ├─ SSE Gateway (/track)   ├─ Test Console (/demo)       │
│  └─ OpenAPI Docs (/docs)                                 │
└──────┬─────────────────────┬──────────────────────┬──────┘
       │ Enqueue READY       │ GEOADD / PubSub      │ ACID Tx
       ▼                     ▼                      ▼
  ┌─────────┐          ┌───────────┐          ┌────────────┐
  │ BullMQ  │─────────▶│   Redis   │          │ PostgreSQL │
  │ Worker  │          │ GEO / Pub │          │  (Source   │
  └─────────┘          └───────────┘          │  of Truth) │
                                              └────────────┘
```

## Quick Start (Local)

1. **Copy environment config:**
   ```powershell
   Copy-Item .env.example .env
   ```
2. **Start PostgreSQL & Redis:**
   ```powershell
   docker compose up -d
   ```
3. **Install dependencies, migrate DB, and start server:**
   ```powershell
   npm install
   npm run migrate
   npm run dev
   ```
4. **Open in browser:**
   - OpenAPI Docs: `http://localhost:3000/docs`
   - Test Dashboard: `http://localhost:3000/demo`
   - Health Check: `http://localhost:3000/health`

## Running Tests & Simulator

- **Unit & integration tests:**
  ```powershell
  npm test
  ```
- **Load simulator (100 moving riders, 200 orders):**
  Start the server in one terminal (`npm run dev`), then run:
  ```powershell
  npm run simulate
  ```

## API & SSE Contract

- `POST /api/orders` (requires `Idempotency-Key` header) — creates order in `PLACED`
- `POST /api/orders/:id/status` — enforces `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (+ `CANCELLED` before `PICKED_UP`)
- `GET /api/orders/:id` — returns order JSON (`id`, `status`, `total`, ...)
- `GET /api/orders/:id/track` — **SSE stream** (`event: snapshot`, `event: status`, `event: rider_assigned`, `event: location` with live `eta_seconds`)
- `POST /api/riders/:id/location` — ingests `{ lat, lng }` pings into Redis GEO
- `GET /api/riders/:id/offers` — returns `{ "offers": [{ "offer_id", "order_id" }] }`
- `POST /api/riders/:id/offers/:offerId/accept` — concurrency-safe offer acceptance
- `POST /api/payments/webhook` — verifies `X-Signature: t=<unix>,v1=<hmac>` (`whsec_aiopen_r2_test`) idempotently
- `POST /api/support/ask` — grounded tool-calling assistant & ops delay classifier
- `POST /api/eval/actors` — test actor seeder (enabled when `ENABLE_EVAL_HOOKS=true`)

## Walkthrough Design Notes

- **How double assignment & over-capacity are prevented:** `acceptOfferForRider` runs inside a PostgreSQL transaction that locks the offer (`FOR UPDATE`), locks the order (`SELECT ... FOR UPDATE`, requiring `status = 'READY'` and `rider_id IS NULL`), and atomically increments rider load (`UPDATE users SET active_order_count = active_order_count + 1 WHERE id = $1 AND active_order_count < capacity`). A table-level `CHECK (active_order_count <= capacity)` provides a second hard guarantee.
- **What happens when a rider accepts after the 30s timeout:** Either the delayed BullMQ `offer-timeout` job has already marked the offer `EXPIRED` and re-enqueued dispatch for the next rider, or `acceptOfferForRider` sees `expires_at <= NOW()`, marks it `EXPIRED`, and rejects with `409 OFFER_EXPIRED`.
- **How location writes scale:** High-frequency 5-second rider pings write only to Redis in one pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET rider:meta:<id>`), avoiding Postgres disk I/O on every ping. Riders silent for `> 60s` are filtered at query time and swept from `riders:geo` every 10s.
