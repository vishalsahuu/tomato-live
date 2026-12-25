# Tomato Live Backend

Real-time food delivery order dispatch, live tracking (SSE), HMAC-verified payments, route-based batching, surge-aware assignment, and grounded AI customer support — engineered for **50,000 orders/day** in one city.

- **Interactive API Docs (Swagger UI):** `/docs` (OpenAPI 3.0.3 JSON at `/docs/openapi.json`)
- **System Design, Diagrams & Trade-offs:** [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## Feature Status

| ID | Feature | Status | Details |
|---|---|---|---|
| **M1** | Auth & Roles (Customer, Restaurant, Rider, Admin) | ✅ Complete | JWT HS256 with live DB role/active check, bcrypt, Zod strict validation, unified error format |
| **M2** | Order State Machine & Idempotency | ✅ Complete | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel rules, 24h user-scoped `Idempotency-Key`, full `order_status_history` & timestamps |
| **M3** | Rider Locations & 60s Offline Detection | ✅ Complete | Redis `GEO` (`riders:geo`) + heartbeat ZSET + PostGIS GiST fallback + auto-offline sweep after 60s silence |
| **M4** | Async Dispatch Engine & Concurrency Safety | ✅ Complete | BullMQ worker (never in HTTP request), 30s DB-clock expiry + auto re-offer, global lock order `orders → riders → rider_offers`, `UNIQUE (order_id)`, capacity enforcement |
| **M5** | Live Tracking (SSE) & Dynamic ETA | ✅ Complete | `GET /api/orders/:id/track`, multiplexed Redis Pub/Sub (1 TCP sub across all clients), fresh snapshot on `Last-Event-ID` reconnect, live Haversine ETA updates on rider pings |
| **M6** | Signed Payment Webhook | ✅ Complete | `POST /api/payments/webhook` (mock payment provider hook), raw-body HMAC-SHA256 (`X-Signature`), replay tolerance, amount check, idempotent `event_id`, duplicate-payment flagging, safe `payment.failed` handling |
| **M7** | Grounded AI Support & Delay Classification | ✅ Complete | `POST /api/support/ask`, deterministic multi-intent tool-calling (`findLatestCustomerOrder`, `getOrderDetails`, `getTrackingSnapshot`, `classifyDelay`) backed by real DB records; zero fabricated status/ETA/location |
| **G1** | Dispatch Race Integration Tests | ✅ Complete | Simultaneous 2-rider acceptance, simultaneous capacity limit, timeout & re-offer, duplicate job safety |
| **G2** | Load & Concurrency Simulator | ✅ Complete | `npm run simulate` — **300 orders + 100 moving riders** in `42.06s`, `300/300` assigned, 0 double assignments, 0 over-capacity riders |
| **Bonus 1** | Route-based 2-Order Batching | ✅ Complete | Matches orders sharing pickup corridor & delivery heading/proximity for `capacity >= 2` riders |
| **Bonus 2** | Surge-Aware Assignment | ✅ Complete | Live demand/supply multiplier (`NORMAL`/`MODERATE`/`HIGH`/`CRITICAL`), dynamic search radius, batching boost, `GET /api/dispatch/status` |
| **Bonus 3** | Rate Limiting | ✅ Complete | Per-IP auth limiter + configurable high-throughput API limiter (`API_RATE_LIMIT_MAX`) |

---

## Technology Stack

- **Backend:** Node.js (`^20.19.0 || >=22.12.0`), TypeScript 5, Express 4
- **Database:** PostgreSQL 16 + PostGIS 3.4, Drizzle ORM, `pg`
- **Cache, Queue & Realtime:** Redis 7, `ioredis`, BullMQ 5, Server-Sent Events (SSE)
- **Security & Validation:** JWT, `bcryptjs`, Zod, Helmet, CORS, `express-rate-limit`, HMAC-SHA256
- **Testing & Docs:** Vitest, Supertest, Node test runner, ESLint, Swagger/OpenAPI 3.0.3
- **Infrastructure:** Multi-stage `Dockerfile`, Docker Compose

---

## Prerequisites

- Node.js `20.19+` or `22.12+`
- Docker Desktop (or PostgreSQL 16 with PostGIS 3.4 + Redis 7)

---

## Local Setup

1. **Install dependencies**
   ```bash
   npm ci
   ```

2. **Configure environment**
   ```bash
   cp .env.example .env
   ```
   Generate a random 32+ character `JWT_SECRET` and set it in `.env`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. **Start PostgreSQL (PostGIS) and Redis**
   ```bash
   docker compose up -d --wait
   ```

4. **Run database migrations**
   ```bash
   npm run migrate
   ```

5. **Seed demo/test accounts (optional)**
   ```bash
   npm run seed
   ```

6. **Start the backend**
   ```bash
   npm run dev
   ```

Verify:
- Health: `http://localhost:3000/health`
- Swagger UI: `http://localhost:3000/docs`
- Dispatch surge metrics: `http://localhost:3000/api/dispatch/status`

### Full Stack in Docker
```bash
cp .env.example .env  # set JWT_SECRET
docker compose --profile app up -d --build
```

### Production Build
```bash
npm run build
npm run migrate:prod
npm start
```

---

## Test Logins & Evaluation Hook

### Demo Accounts (`npm run seed`)
Running `npm run seed` idempotently creates one account per role (default password `TomatoDemo123!`, override with `SEED_PASSWORD`):

| Role | Email | Password |
|---|---|---|
| Customer | `customer@tomato.demo` | `TomatoDemo123!` |
| Restaurant | `restaurant@tomato.demo` | `TomatoDemo123!` |
| Rider (capacity 2, online) | `rider@tomato.demo` | `TomatoDemo123!` |
| Admin | `admin@tomato.demo` | `TomatoDemo123!` |

You can also create a custom admin with `ADMIN_EMAIL` and `ADMIN_PASSWORD` (12+ chars) in `.env` and `npm run create-admin`.

### Automated Evaluation Hook (`EVAL_HOOK_ENABLED=true`)
- `POST /api/eval/actors` provisions riders, restaurants, and customers near given coordinates with ready-to-use JWT tokens and registers riders in Redis GEO immediately.
- Keep `EVAL_HOOK_ENABLED=false` outside evaluation environments.

---

## Environment Variables (`.env.example`)

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test`, or `production` |
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | required | PostgreSQL/PostGIS connection URL |
| `PG_POOL_MAX` | `20` | PostgreSQL pool size |
| `REDIS_URL` | required | Redis connection URL |
| `JWT_SECRET` | required | Random secret (32+ chars); placeholder rejected at startup |
| `JWT_EXPIRES_IN` | `1h` | JWT expiration duration |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook secret (replace in real production) |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay protection tolerance window |
| `EVAL_HOOK_ENABLED` | `false` | Enables `POST /api/eval/actors` |
| `CORS_ORIGIN` | empty | Comma-separated allowed origins |
| `TRUST_PROXY` | `false` | Set to `1` behind a reverse proxy (Railway/Render/Nginx) |
| `RATE_LIMIT_MAX` | `100` | Auth route limit (req/min per IP) |
| `API_RATE_LIMIT_MAX` | `20000` | General API limit (req/min per IP) |
| `OFFER_TIMEOUT_MS` | `30000` | Rider offer expiry timeout (ms) |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence duration before marking rider offline |
| `DISPATCH_RADIUS_KM` | `15` | Base search radius for nearest riders |
| `DISPATCH_CONCURRENCY` | `10` | BullMQ dispatch worker concurrency |
| `OFFLINE_SWEEP_MS` | `10000` | Offline sweep & recovery interval |
| `AVG_DELIVERY_SPEED_KMH` | `25` | Average speed for Haversine ETA |
| `PREP_BUFFER_MINUTES` | `10` | Prep time buffer for `ACCEPTED` ETA |

---

## API Endpoints

| Method & Path | Access | Description |
|---|---|---|
| `GET /health` | Public | PostgreSQL & Redis readiness check |
| `GET /docs` | Public | Swagger UI |
| `GET /docs/openapi.json` | Public | OpenAPI 3.0.3 specification |
| `GET /api/dispatch/status` | Public | Live surge multiplier, level, radius, and batched rider count |
| `POST /api/auth/register/{customer,restaurant,rider}` | Public | Register a new account |
| `POST /api/auth/login` | Public | Login and obtain JWT |
| `POST /api/orders` | `CUSTOMER` | Create order (supports `Idempotency-Key`) |
| `GET /api/orders/:id` | Owner, Restaurant, Assigned Rider, `ADMIN` | Order details, items, payment, rider, timestamps & history |
| `POST /api/orders/:id/status` | Role-restricted | State transitions (`READY` triggers async BullMQ dispatch) |
| `GET /api/orders/:id/track` | Owner, Restaurant, Assigned Rider, `ADMIN` | Live SSE tracking stream (`snapshot`, `rider.location`, `order.status`, ETA) |
| `POST /api/riders/:id/location` | Owning `RIDER`, `ADMIN` | Ingest GPS ping + optional `isAvailable` |
| `GET /api/riders/:id/offers` | Owning `RIDER`, `ADMIN` | Returns `{ offers: [{ offer_id, order_id }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | Owning `RIDER`, `ADMIN` | Atomically accept offer & assign order |
| `POST /api/riders/:id/offers/:offerId/reject` | Owning `RIDER`, `ADMIN` | Reject offer & trigger re-dispatch |
| `POST /api/payments/webhook` | HMAC `X-Signature` | Verify payment webhook (idempotent, replay-protected) |
| `POST /api/support/ask` | Authenticated | Grounded AI customer support using DB tools |
| `POST /api/eval/actors` | Public when `EVAL_HOOK_ENABLED=true` | Provision test riders, restaurants, customers with tokens |

### Quick Example Requests

```bash
# Create an order (idempotent)
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: order-key-1" \
  -H "Content-Type: application/json" \
  -d '{"restaurantId":"<id>","deliveryLocation":{"lat":29.97,"lng":76.88},"items":[{"name":"Thali","quantity":2,"price":250}]}'

# Signed payment webhook
BODY='{"id":"event_123","type":"payment.succeeded","data":{"order_id":"<id>","amount":500}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac whsec_aiopen_r2_test | awk '{print $NF}')
curl -X POST http://localhost:3000/api/payments/webhook \
  -H "X-Signature: t=$T,v1=$SIG" \
  -H "Content-Type: application/json" \
  -d "$BODY"

# Ask grounded AI support
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"orderId":"<id>","question":"Why is my order late?"}'

# Live dispatch surge & batching status
curl http://localhost:3000/api/dispatch/status
```

---

## Testing & Simulation

```bash
npm run lint -- --max-warnings=0  # ESLint across src and tests
npm run typecheck                 # Strict TypeScript check
npm run build                     # Production compile to dist/
npm run test:unit                 # Unit tests (no DB/Redis needed)
npm run test:integration          # Integration, race, timeout, SSE, batching & AI support tests
npm test                          # Run unit + integration suites
bash scripts/verify.sh            # Full clean-DB verification pipeline
```

### Load & Concurrency Simulator
Against a running server with `EVAL_HOOK_ENABLED=true`:
```bash
SIM_BASE_URL=http://127.0.0.1:3000 SIM_ORDERS=300 SIM_RIDERS=100 SIM_RIDER_CAPACITY=4 npm run simulate
```
Verifies zero duplicate assignments, zero over-capacity riders, and prints p50/p95/p99 latencies.

### Verified QA & Audit Results (2026-12-25)

Executed against real **PostgreSQL 16 + PostGIS 3.4** and **Redis 7** (see [FINAL_GAP_ANALYSIS.md](./reports/FINAL_GAP_ANALYSIS.md), [CAPACITY_2_EVALUATION.md](./reports/CAPACITY_2_EVALUATION.md), [FINAL_SECURITY_REVIEW.md](./reports/FINAL_SECURITY_REVIEW.md), and [FINAL_DEPLOYMENT_READINESS.md](./reports/FINAL_DEPLOYMENT_READINESS.md)):

| Check | Result |
|---|---|
| `npm run lint -- --max-warnings=0` | Pass (0 errors, 0 warnings) |
| `npm run typecheck` & `npm run build` | Pass |
| `npm run migrate:prod` (migrations `001`–`004`, run twice) | Pass (idempotent) |
| `npm run test:unit` | **25 / 25** passed (9 suites) |
| `npm run test:integration` | **33 / 33** passed (3 files) |
| `npm run test:qa` | **33 / 33** passed (12 files, incl. price tampering & 100 concurrent SSE subscribers) |
| `npm run test:integrity` | **10 / 10** DB & BullMQ invariants passed (`0` violations) |
| Capacity-2 Eval (`100` riders, cap `2`, `300` orders) | **17.12s** — `300/300` assigned, `297` delivered, max load `2`, `0` dups, `0` over-cap |
| Worker `SIGKILL` Crash Recovery | **15 / 15** recovered & assigned, `0` lost, `0` dups, `0` over-cap |
| Stress Test 1 — Normal (`200` orders, `100` riders, cap `2`) | **69.33s** — `4,400/4,400` OK, `200/200` assigned, `0` dups, `0` over-cap |
| Stress Test 2 — Eval (`300` orders, `100` riders, cap `3`) | **40.46s** — `3,200/3,200` OK, `300/300` assigned, `0` dups, `0` over-cap |
| Stress Test 3 — Burst (`300` orders, conc `60`, cap `3`) | **41.09s** — `3,300/3,300` OK, `300/300` assigned, `0` dups, `0` over-cap |
| Stress Test 4 — Location (`100` riders, 5s pings, ~2 min) | **116.24s** — `2,400/2,400` OK, `0` failed, `p95=118ms` |
| Stress Test 5 — Sustained (5 min full delivery lifecycle) | **302.14s** — `9,675/9,675` OK, `645/645` orders, `0` dups, `0` over-cap |

Additional QA commands:
```bash
npm run test:qa         # 12-file QA suite
npm run test:integrity  # 10-point DB & BullMQ integrity checker
npm run test:stress     # Configurable stress workloads (normal, eval, burst, location, sustained)
```

---

## AI Usage Log

This project was built iteratively with AI-assisted engineering:
- **Initial scaffold & Phase 1 core**: Express/TypeScript layered layout, JWT/RBAC middleware, Drizzle ORM mappings, PostGIS migration `001_init.sql`, HMAC webhook signature verification, idempotency hashing, OpenAPI spec & sync tests.
- **Phase 2 & 3 implementation**: Migration `002_phase2_history_and_tracking.sql`, Redis GEO + PostGIS fallback location ingestion, 60s offline sweep, BullMQ async dispatch worker with 30s delayed offer timeouts and deadlock-safe lock ordering, SSE live tracking with Pub/Sub & ETA updates, grounded DB-tool AI support with delay classification, and concurrency simulator.
- **Bonus & verification pass**: Added route-based 2-order batching (`evaluateRouteBatch`), live surge-aware dispatch (`computeSurgeMetrics`, `GET /api/dispatch/status`), demo seed script (`npm run seed`), `Dockerfile`, `ARCHITECTURE.md`, and real-service verification against PostgreSQL 16/PostGIS 3.4 and Redis 7 (lint, typecheck, build, unit tests, integration/race tests, and 200/300-order simulations).
- **Bugs caught & fixed during real execution**: Eliminated concurrent `Promise.all` calls on shared `pg` transaction clients; fixed `uuid[]` array parameter binding in `simulate.ts`; decoupled pure `geo.ts`/`surge.ts` helpers from `env.ts` so unit tests run cleanly without environment variables; resolved a test-setup race in `dispatch.test.ts` between raw SQL offer injection and the live BullMQ worker.

---

## Known Limitations

- **AI Support (`POST /api/support/ask`):** Uses deterministic rule/keyword multi-intent routing over real DB/tracking tool functions (not an external LLM agent). This eliminates hallucinations and API outages while keeping responses strictly grounded.
- **SSE Authentication & Replay:** `GET /api/orders/:id/track` requires `Authorization: Bearer <token>` (browsers must use `fetch()` streaming or an `EventSource` polyfill, since native `EventSource` cannot send custom headers). On reconnect, `Last-Event-ID` is echoed in `reconnectedFrom` and a fresh DB `snapshot` is sent; Redis Pub/Sub is ephemeral and does not provide persistent historical event replay.
- **Idempotency-Key:** Optional on `POST /api/orders` for backwards compatibility with callers that omit it; passing the header enforces strict 24-hour user-scoped idempotency.
- **Server-side pricing (`menu_items`):** Enforced automatically whenever a restaurant has matching active `menu_items` rows (`422 PRICE_MISMATCH` on tampering). Restaurants without catalog rows keep backwards compatibility for automated evaluation hooks.
- **Rate limiting:** In-memory per instance (`express-rate-limit`); attach `rate-limit-redis` when running multiple API replicas.
- **Mock payment webhook:** `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` is the public challenge test secret only — never trust it in real payment processing. No currency field is included in the challenge webhook payload.
- **Dependency advisories:** `npm audit --omit=dev` reports 4 advisories (`zod@3.25.76` high, `bullmq@5.81.6` moderate via `cron-parser@4.9.0` & `semver@7.8.5`), all requiring semver-major upgrades (`zod@4.6.7`, `bullmq@6.9.2`). Deferred to avoid breaking changes before submission.
- **ETA model:** Straight-line Haversine distance with configurable city speed instead of live road traffic routing.
- **Swagger UI:** Assets load from `cdn.jsdelivr.net`; `/docs/openapi.json` has no external dependency.
