# Tomato Live — QA Test Report

**Execution Date:** 2026-12-25  
**Environment:** Windows, Node.js `v24.13.0`, PostgreSQL 16 + PostGIS 3.4 (Docker), Redis 7 Alpine (Docker)  
**Isolation:** Dedicated throwaway database `tomato_qa` and Redis DB `14` (local `.env`, `tomato` DB, and Redis `db0` untouched).

---

## Executive Summary

| Suite | Files | Passed | Failed | Skipped | Status |
|---|---:|---:|---:|---:|---|
| ESLint (`npm run lint -- --max-warnings=0`) | `src/`, `tests/` | Exit 0 | 0 | — | **PASS** |
| TypeScript (`npm run typecheck`) | `src/`, `tests/` | Exit 0 | 0 | — | **PASS** |
| Production build (`npm run build`) | `src/` → `dist/` | Exit 0 | 0 | — | **PASS** |
| Idempotent migrations (`npm run migrate:prod` × 2) | `001`–`003` | Exit 0 | 0 | — | **PASS** |
| Existing unit tests (`npm run test:unit`) | 3 files (9 suites) | **25** | 0 | 0 | **PASS** |
| Existing integration tests (`npm run test:integration`) | 3 files | **33** | 0 | 0 | **PASS** |
| Dedicated QA suite (`npm run test:qa`) | 11 files | **29** | 0 | 0 | **PASS** |
| DB & Queue integrity (`npm run test:integrity`) | 10 checks | **10** | 0 | — | **PASS** |
| **Grand Total Automated Tests** | **17 test files** | **87** | **0** | **0** | **PASS** |

---

## Bugs Found & Fixed During This QA Pass

| Bug ID | Root Cause | Fix Applied | Verification |
|---|---|---|---|
| **BUG-01** | `trackOrder` (`src/controllers/index.ts`) called `throw err` after `res.flushHeaders()` if `subscribe` failed, which would invoke Express `errorHandler` after headers were sent (`ERR_HTTP_HEADERS_SENT`). | Added explicit `try/catch` logging and clean stream teardown without calling `errorHandler`. | Verified in `tests/qa/tracking.test.ts` + `tsc`/`eslint`. |
| **BUG-02** | `trackOrder` created 1 dedicated Redis subscriber TCP connection per open SSE client (`createSubscriber()`), risking connection exhaustion under load. | Implemented ref-counted multiplexed subscriber (`subscribeOrderChannel()` + `closeTrackingSubscriber()`) in `src/services/tracking.ts` sharing 1 Redis TCP connection across all SSE clients; wired into `src/server.ts` graceful shutdown. | Verified with **100 concurrent SSE subscribers** in `tests/qa/tracking.test.ts` (`TRK-10`), all 100 received live location updates. |
| **BUG-03** | `classifyQuestionIntent` (`src/services/support.ts`) returned a single intent and matched `where` before `late`, omitting delay explanations on combined questions like *"Where is my rider and why is it late?"*. | Upgraded to multi-intent matching (`classifyQuestionIntents`) returning status, delay explanation, rider location, and ETA whenever relevant. | Verified in `tests/qa/ai-support.test.ts` (`AI-01..10`). |
| **BUG-04** | `rider_offers` had `UNIQUE (order_id, rider_id)` only — no DB-level guard enforcing at most one active `PENDING` offer per order. | Added `migrations/003_single_pending_offer.sql` creating partial unique index `rider_offers_one_pending_per_order_idx` on `rider_offers(order_id) WHERE status = 'PENDING'`. | Verified in `tests/qa/dispatch-race.test.ts` (`RACE-01`), `tests/integration/dispatch.test.ts`, and `INT-02`/`INT-10` integrity checks. |
| **TEST-01** | `tests/integration/dispatch.test.ts` raw SQL insert collided with the live worker's existing `PENDING` offer once `003_single_pending_offer.sql` was added. | Updated test setup to expire existing pending offer before testing DB constraint rejection. | Verified in `npm run test:integration` (33/33 pass). |
| **TEST-02** | `tests/qa/helpers.ts` declared `placeOrder`/`payOrder` as `async`, breaking Supertest `.expect()` chaining. | Removed `async` keyword so helpers return Supertest `Test` directly. | Verified in `npm run typecheck` (exit 0). |

---

## Detailed QA Test Results (`tests/qa/`)

| Test ID | Req | Scenario | Expected | Actual | Status | File |
|---|---|---|---|---|---|---|
| `M1-01..05` | M1 | Valid, missing, invalid, expired, tampered JWT | 200 valid; 401 with unified `{ error }` otherwise | Matched exactly | **PASS** | `tests/qa/auth.test.ts` |
| `M1-06..10` | M1 | Cross-role & cross-owner access (all 4 roles) | 403/404 for unauthorized; 200 for Admin | Matched exactly | **PASS** | `tests/qa/auth.test.ts` |
| `M1-11..14` | M1 | Invalid body, missing fields, bad UUID, SQLi attempts | 400 validation errors; SQLi stored harmlessly | Matched exactly | **PASS** | `tests/qa/auth.test.ts` |
| `M1-15` | M1 | Deactivated user JWT & role privilege escalation | 400 extra `role`; 401 revoked JWT | Matched exactly | **PASS** | `tests/qa/auth.test.ts` |
| `M1-16` | M1/Bonus | Burst auth login requests exceeding `RATE_LIMIT_MAX` | HTTP 429 triggered | Returned 429 | **PASS** | `tests/qa/auth.test.ts` |
| `M2-01..12` | M2 | Full lifecycle + unpaid gate + skips + repeats + invalid cancel + reads | Legal steps pass; illegal 409/403 | Matched exactly | **PASS** | `tests/qa/orders.test.ts` |
| `M2-13` | M2 | Cancel paid order | `CANCELLED`, payment `REFUND_PENDING`, `cancelledAt` set | Matched exactly | **PASS** | `tests/qa/orders.test.ts` |
| `IDEM-01` | M2 | Duplicate order with same key after payment | Same `id`, `status: PLACED`, `Idempotent-Replayed: true`, 1 DB row | Matched exactly | **PASS** | `tests/qa/idempotency.test.ts` |
| `IDEM-02` | M2 | Same payload with different keys | 2 distinct order IDs | Matched exactly | **PASS** | `tests/qa/idempotency.test.ts` |
| `IDEM-03` | M2 | Missing `Idempotency-Key` | Optional header creates new order (documented behavior) | 2 distinct IDs created | **PASS** (note below) | `tests/qa/idempotency.test.ts` |
| `IDEM-04` | M2 | 10 concurrent requests with same key | Strictly 1 unique order ID | 1 unique ID across 10×201 | **PASS** | `tests/qa/idempotency.test.ts` |
| `IDEM-05` | M2 | Same key reused with different body | 422 `IDEMPOTENCY_KEY_REUSED` | Matched exactly | **PASS** | `tests/qa/idempotency.test.ts` |
| `IDEM-06` | M2 | Same key across different customers | Isolated per user (2 orders) | Matched exactly | **PASS** | `tests/qa/idempotency.test.ts` |
| `LOC-01..05` | M3 | Valid GPS, invalid lat/lng, repeated updates | Rejects invalid 400; previous coords uncorrupted | Matched exactly | **PASS** | `tests/qa/rider-location.test.ts` |
| `LOC-06..09` | M3 | 60s silent offline sweep, excluded from offers, reconnect | `is_online=false`, `NO_RIDER_AVAILABLE`, ping restores online | Matched exactly | **PASS** | `tests/qa/rider-location.test.ts` |
| `DISP-A` | M4 | Nearest of 10 riders at different distances | Closest rider (index 7) gets sole `PENDING` offer | Matched exactly | **PASS** | `tests/qa/dispatch.test.ts` |
| `DISP-B` | M4 | Explicit offer rejection + cross-rider `403` | Re-dispatches immediately to rider 2; cross-rider 403 | Matched exactly | **PASS** | `tests/qa/dispatch.test.ts` |
| `DISP-F/G` | M4 | No riders → rider returns online → recovery sweep + lost timeout sweep | Stuck order requeued & offered; overdue offer expired | Matched exactly | **PASS** | `tests/qa/dispatch.test.ts` |
| `RACE-01` | M4 | Second raw SQL `PENDING` offer on same order | Rejected by partial unique index | Rejected (`23505`) | **PASS** | `tests/qa/dispatch-race.test.ts` |
| `RACE-02` | M4 | 10 parallel `dispatchOrder()` calls | Strictly 1 `PENDING` offer | `count=1` | **PASS** | `tests/qa/dispatch-race.test.ts` |
| `RACE-03` | M4 | Capacity 2 with 3 simultaneous accepts | `[200, 200, 409]`, `RIDER_AT_CAPACITY`, load=2 | Matched exactly | **PASS** | `tests/qa/dispatch-race.test.ts` |
| `RACE-04` | M4 | 25 concurrent READY orders across 10 riders (cap 3) | 25/25 assigned, 0 duplicates, 0 over-capacity | Matched exactly | **PASS** | `tests/qa/dispatch-race.test.ts` |
| `TMO-01` | M4 | Real BullMQ delayed offer timeout (`1200ms` test env) | Auto-expired, reassigned to rider 2, late accept `409 OFFER_EXPIRED`, 1 row | Matched exactly | **PASS** | `tests/qa/offer-timeout.test.ts` |
| `TRK-01..09` | M5 | SSE auth, snapshot, live GPS, ETA decrease, reconnect, DELIVERED | All events delivered cleanly, unauthorized blocked | Matched exactly | **PASS** | `tests/qa/tracking.test.ts` |
| `TRK-10` | M5 | 100 concurrent SSE tracking subscribers | All 100 receive snapshot + live location via 1 shared Redis sub | 100/100 received | **PASS** | `tests/qa/tracking.test.ts` |
| `PAY-01..06` | M6 | Valid HMAC + missing, invalid, wrong secret, modified body, stale ts | 401 on forged/tampered/stale; 200 valid | Matched exactly | **PASS** | `tests/qa/payment-webhook.test.ts` |
| `PAY-07..13` | M6 | Wrong amount, unknown order, other order amt, invalid type, `payment.failed`, 5 concurrent dups | 422/404 rejected; `last_payment_error` saved; 1 payment row, 4 duplicates | Matched exactly | **PASS** | `tests/qa/payment-webhook.test.ts` |
| `AI-01..10` | M7 | All 10 support scenarios (incl. combined where+late, prompt injection, no orderId, unrelated) | Grounded real DB answers, zero leaks, zero inventions | Matched exactly | **PASS** | `tests/qa/ai-support.test.ts` |
| `DB-01..10` | Phase 10 | All 10 relational & concurrency invariants | 0 violations on every check | `violations=0` | **PASS** | `tests/qa/database-integrity.test.ts` |

---

## Remaining Notes / Non-Blocking Gaps

- **`Idempotency-Key` is optional** on `POST /api/orders` (`IDEM-03`) to avoid breaking callers that omit it; passing it guarantees strict idempotency.
- **Process crash mid-job:** `sweepDispatchRecovery()` recovers both stuck `READY` orders and overdue `PENDING` offers, verified in `DISP-F/G`. An OS `SIGKILL` chaos test against a separate worker process was **NOT TESTED**.
- **External LLM phrasing layer:** Not used; `POST /api/support/ask` is 100% deterministic DB-tool grounded (eliminates hallucination and LLM API outages).
- **In-memory rate limiting:** Single-instance only; use `rate-limit-redis` when horizontally scaling multiple API replicas.
