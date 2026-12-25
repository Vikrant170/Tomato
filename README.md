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

1. **Copy environment config (`.env.example`):**
   ```powershell
   Copy-Item .env.example .env
   ```
   Key variables in `.env.example`:
   - `DATABASE_URL` — PostgreSQL connection string
   - `REDIS_URL` — Redis connection string (`redis://` or `rediss://` for TLS)
   - `JWT_SECRET` — Secret used to sign/verify role JWTs
   - `PAYMENT_WEBHOOK_SECRET` — Set to `whsec_aiopen_r2_test` for signed payment webhooks
   - `ENABLE_EVAL_HOOKS` — Set to `true` to enable `POST /api/eval/actors`
   - `RUN_WORKER_IN_API` — Set to `true` to run the BullMQ dispatch worker in-process
   - `GEMINI_API_KEY` / `OPENAI_API_KEY` — Optional LLM keys for `/api/support/ask` (uses grounded deterministic fallback if unset)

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

## Test Logins & Tokens

There are no hardcoded passwords; all roles (`customer`, `restaurant`, `rider`, `admin`) authenticate with Bearer JWTs:

- **Seed test actors & tokens in one call** (requires `ENABLE_EVAL_HOOKS=true`):
  ```bash
  curl -X POST http://localhost:3000/api/eval/actors \
    -H "Content-Type: application/json" \
    -d '{"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 12.9716, "lng": 77.5946}, "rider_capacity": 2}'
  ```
- **Mint a dev/admin JWT directly:**
  ```bash
  curl -X POST http://localhost:3000/api/auth/token \
    -H "Content-Type: application/json" \
    -d '{"id": "00000000-0000-4000-8000-000000000001", "role": "admin"}'
  ```
- Or open `http://localhost:3000/demo` and click **Seed Actors** to test the full flow interactively.

## Feature Status

| Area | Feature | Status |
| :--- | :--- | :--- |
| M1 | JWT Auth & Roles (`customer`, `restaurant`, `rider`, `admin`), Zod validation, unified error format, `/docs` | Done |
| M2 | Order state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + `CANCELLED`) & `Idempotency-Key` | Done |
| M3 | High-frequency Redis GEO rider locations & 60s offline detection | Done |
| M4 | BullMQ async dispatch worker, 30s offer timeout & re-offer, concurrency-safe `FOR UPDATE` accept | Done |
| M5 | Live SSE tracking (`GET /api/orders/:id/track`) with Haversine + 1.3x road-factor ETA | Done |
| M6 | Signed payment webhook (`X-Signature` HMAC-SHA256 + 300s anti-replay + idempotent `payment_events`) | Done |
| M7 | Grounded AI support (`POST /api/support/ask`) with tool calling & ops delay classification | Done |
| G1 | Automated integration & concurrency race tests (`npm test`, 36 tests) | Done |
| G2 | 100-rider, 200-order load simulator (`npm run simulate`) | Done |
| Bonus | 2-order route-aware batching (`evaluateRouteBatch`, max 2.5 km detour) | Done |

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
  To run against a remote/Render URL (`BASE_URL` in `.env`):
  ```powershell
  npm run simulate:render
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

## AI Usage Log

- **Development assistance:** Used AI pair-programming to scaffold the Fastify/TypeScript modules, PostgreSQL schema, BullMQ dispatch worker, SSE tracking stream, Vitest test suites, and load simulator, with step-by-step verification via `tsc --noEmit`, `npm test`, and live `npm run simulate` runs.
- **Runtime AI (`POST /api/support/ask`):** Uses Gemini/OpenAI tool-calling (`get_order_details`, `get_dispatch_status`, `get_rider_eta`, `get_order_timeline`) with strict grounding prompts and a deterministic fallback so order statuses and ETAs are never fabricated.
