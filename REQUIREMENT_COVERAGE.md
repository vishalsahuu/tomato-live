# Tomato Live — Requirement Coverage & Final Scorecard

**Verification Date:** 2026-12-25  
**Overall Completion:** **~98%** of all technical requirements (all mandatory M1–M7, G1–G2, and all 3 bonus features implemented and verified; live cloud deployment pending).

---

## Final Evaluation Scorecard (Evidence-Backed)

| Area | Max Points | Status | Evidence | Gaps / Notes |
|---|---:|---|---|---|
| API design and auth (M1) | 10 | **PASS** | `src/middleware/auth.ts`, `src/middleware/http.ts`, `src/validators/schemas.ts`, `src/docs/openapi.ts`; `tests/qa/auth.test.ts` (5/5), `tests/unit/docs.test.ts` | None critical |
| State machine and idempotency (M2) | 15 | **PASS** | `src/lib/orderState.ts`, `src/services/orders.ts`; `tests/qa/orders.test.ts` (2/2), `tests/qa/idempotency.test.ts` (6/6), `tests/unit/core.test.ts` | `Idempotency-Key` is optional (documented) so omitting it creates distinct orders |
| Location store (M3) | 10 | **PASS** | `src/services/locations.ts`, `src/workers/maintenance.ts`; `tests/qa/rider-location.test.ts` (2/2); Stress Test 4 (`2,400/2,400` pings OK, `p95=171ms`, `0` fail) | Active order coords queried from Postgres on 5s pings |
| Dispatch concurrency (M4) | 20 | **PASS** | `src/services/dispatch.ts`, `src/queues/dispatch.ts`, `src/workers/dispatch.ts`, `migrations/003_single_pending_offer.sql`; `dispatch.test.ts`, `dispatch-race.test.ts`, `offer-timeout.test.ts`; Eval Stress Test (`300/300` in `45.44s`), Burst Stress (`300/300` in `42.62s`), Sustained 5m (`615/615`), `0` dups, `0` over-cap, `0` dup pending | None |
| Realtime tracking and ETA (M5) | 15 | **PASS** | `src/services/tracking.ts` (multiplexed Redis Pub/Sub subscriber), `src/controllers/index.ts`, `src/lib/geo.ts`; `tests/qa/tracking.test.ts` (incl. **100 concurrent SSE subscribers**, `100/100` delivered) | Native browser `EventSource` needs polyfill for `Authorization` header |
| Payment webhook (M6) | 10 | **PASS** | `src/app.ts:22`, `src/lib/signature.ts`, `src/services/payments.ts`; `tests/qa/payment-webhook.test.ts` (2/2 covering all 13 scenarios), `tests/unit/core.test.ts` | No currency field in payload; different `event_id` duplicate charge ignored |
| AI support (M7) | 10 | **PASS** | `src/services/support.ts` (multi-intent fix + deterministic DB tools + delay classifier); `tests/qa/ai-support.test.ts` (all 10 scenarios incl. combined where+late & prompt injection) | Deterministic only (zero hallucination, no external LLM key required) |
| Engineering (Tests, Docker, Docs) | 10 | **PARTIAL** | `Dockerfile`, `docker-compose.yml`, `README.md`, `ARCHITECTURE.md`, `QA_TEST_REPORT.md`, `PERFORMANCE_REPORT.md`, `SECURITY_AUDIT.md`, **87/87 tests pass**, **10/10 DB integrity pass**, lint/typecheck/build exit 0 | Live cloud deployment URL not yet created |
| Bonus (Batching, Surge, Rate Limit) | +30 | **PASS** | `evaluateRouteBatch()` (`src/lib/geo.ts`), `computeSurgeMetrics()` (`src/lib/surge.ts`, `GET /api/dispatch/status`), `express-rate-limit` (`src/routes/index.ts`, verified `429` in `M1-16`) | Rate limit store is in-memory per instance |

**Total Automated Verification:** **87 / 87 tests passing**, **10 / 10 DB invariants passing**, **20,625 / 20,625 stress HTTP requests passing (0 failures)**.

---

## Exact Required API Contract Checklist

| Contract Endpoint | Implemented | Exact Format Verified |
|---|---|---|
| `POST /api/orders` | Yes | Returns `{ id, status, total, restaurantId, createdAt }`; idempotent with `Idempotency-Key` |
| `POST /api/orders/:id/status` | Yes | Legal transitions + payment gate + post-commit BullMQ enqueue |
| `POST /api/riders/:id/location` | Yes | Validates lat/lng bounds, updates PostGIS + Redis GEO + active SSE ETAs |
| `POST /api/riders/:id/offers/:offerId/accept` | Yes | Atomic lock order `orders → riders → rider_offers`, DB clock expiry, capacity check |
| `GET /api/orders/:id` | Yes | Includes `id`, `status`, `total`, items, payment, assignedRider, timestamps, history |
| `GET /api/orders/:id/track` | Yes | SSE stream (`snapshot`, `rider.location`, `order.status`, live ETA, `Last-Event-ID`) |
| `POST /api/eval/actors` | Yes | Exact `{ riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }` (`EVAL_HOOK_ENABLED`) |
| `GET /api/riders/:id/offers` | Yes | Exact `{ offers: [{ offer_id, order_id }] }` |
| `POST /api/payments/webhook` | Yes | Raw-body HMAC-SHA256, `X-Signature: t=<unix>,v1=<hex>`, `whsec_aiopen_r2_test` |
| `POST /api/support/ask` | Yes | Grounded DB-tool response + delay classification |
| `GET /docs` | Yes | Swagger UI + OpenAPI 3.0.3 JSON at `/docs/openapi.json` |

---

## Reproduction Commands

```bash
# Static checks & build
npm run lint -- --max-warnings=0
npm run typecheck
npm run build

# Migrate clean DB (run twice to verify idempotency)
DATABASE_URL=postgres://tomato:tomato@localhost:5432/tomato_qa npm run migrate:prod

# All automated tests (point DATABASE_URL / REDIS_URL to isolated throwaway instances)
npm test               # 25 unit + 33 integration
npm run test:qa        # 29 dedicated QA tests across 11 files
npm run test:integrity # 10 SQL & BullMQ integrity invariants

# Existing simulator (200 or 300 orders)
SIM_BASE_URL=http://127.0.0.1:3000 SIM_ORDERS=300 SIM_RIDERS=100 SIM_RIDER_CAPACITY=3 npm run simulate

# Full stress suite (workloads: normal, eval, burst, location, sustained, all)
STRESS_BASE_URL=http://127.0.0.1:3000 STRESS_MODE=all npm run test:stress
```
