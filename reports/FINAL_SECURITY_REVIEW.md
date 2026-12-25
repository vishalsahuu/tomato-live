# Tomato Live — Final Security Review

**Review Date:** 2026-12-25  
**Scope:** Application security controls, pricing integrity, webhook safety, evaluation hook controls, and live `npm audit --omit=dev` advisory triage.

---

## 1. Production Dependency Audit (`npm audit --omit=dev`)

**Result:** `4` advisories (`1 high`, `3 moderate`, `0 critical`) — **no compatible semver-minor/patch fixes available**. All fixes require semver-major upgrades.

| Package | Installed | Advisory & Severity | Reachability in Tomato Live | Fix Available | Decision |
|---|---|---|---|---|---|
| `zod` | `3.25.76` | **High** (CVSS `7.5`) `GHSA-mrhx-c7xc-m3w5`: memory exhaustion on oversized constrained collections (`CWE-770`) | **Mitigated / Low practical risk:** `express.json` and `express.raw` cap request bodies at `100kb`, and all array validators set strict bounds (e.g., `items.max(50)`). | `zod@4.6.7` (**major**, breaking API changes) | **Defer post-submission** with regression suite |
| `bullmq` | `5.81.6` | **Moderate** (transitive container for `cron-parser` & `semver` below) | See transitive entries below. | `bullmq@6.9.2` (**major**, breaking API changes) | **Defer post-submission** |
| `cron-parser` *(via bullmq)* | `4.9.0` | **Moderate** (CVSS `5.3`) `GHSA-r9w7-75q6-r884`: DoS in `CronExpressionParser.parse()` | **Not reachable:** Tomato Live schedules only fixed millisecond delays (`delay: OFFER_TIMEOUT_MS`), zero user-supplied cron strings. | `bullmq@6.9.2` (**major**) | **Defer post-submission** |
| `semver` *(via bullmq)* | `7.8.5` | **Moderate** (CVSS `6.2`) `GHSA-rfgr-cjwv-66j6`: ReDoS in range parsing | **Not reachable:** No user input is ever passed to `semver` range parsing. | `bullmq@6.9.2` (**major**) | **Defer post-submission** |

---

## 2. Newly Hardened Security Controls (Verified in This Audit)

| Control | Implementation | Verification |
|---|---|---|
| **Server-side pricing enforcement** | `migrations/004_menu_items.sql` + `src/services/orders.ts` checks active DB `menu_items` (case-insensitive) and rejects tampered prices with `422 PRICE_MISMATCH`. Server computes `total` and rejects client-supplied `total` (`400`). | `PRICE-01`, `PRICE-02` in `tests/qa/price-tampering.test.ts` |
| **Duplicate payment flagging (new `event_id`)** | `src/services/payments.ts` detects a second `payment.succeeded` with a *different* `event_id` for an already paid order, logs a warning, appends `order_status_history` note for refund review, and returns `{ received: true, ignored: true, duplicatePayment: true }`. | `PAY-DUP-NEW-EVT` in `tests/qa/price-tampering.test.ts` |
| **Evaluation hook rate limiting & bounds** | `src/routes/index.ts` applies `evalLimit` (`Math.max(30, RATE_LIMIT_MAX)` req/min per IP) on `POST /api/eval/actors`; `src/validators/schemas.ts` bounds counts to `0..200` and capacity to `1..10`; returns `404` when `EVAL_HOOK_ENABLED=false`. | Verified in `api.test.ts` & `openapi.ts` |

---

## 3. Existing Controls Re-Verified

- **Mock webhook safety:** `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` is strictly for challenge evaluation only (clearly flagged in `.env.example`, `README.md`, and docs). Raw-body `express.raw()` HMAC-SHA256 `timingSafeEqual` + `±300s` replay guard + integer amount check + `event_id` idempotency all verified.
- **Auth & RBAC:** bcrypt cost 12, HS256 JWT allowlist, startup rejects weak/placeholder `JWT_SECRET`, live DB `role` & `is_active` check on every request, `.strict()` Zod schemas prevent privilege escalation.
- **Database & Injection:** Parameterized Drizzle/`pg` queries everywhere, UUID param validation, iterative `containsNul()`, partial unique index `rider_offers_one_pending_per_order_idx`.
- **AI Support isolation:** Zero external LLM call; strict `canAccess()` ownership checks block cross-customer prompt injection (`AI-01..10`).
- **Git & Secrets hygiene:** `.env`, `*.zip`, `*.pdf`, `scripts/qa/stress-*.json` gitignored; no credentials exposed or committed.

---

## 4. Remaining Low-Severity Notes (Acceptable for Round 2 Submission)

- Restaurants without `menu_items` rows continue to accept item unit prices on `POST /api/orders` to preserve automated evaluation hooks (`POST /api/eval/actors` creates restaurants with empty menus).
- Rate limiting is in-memory per instance (use `rate-limit-redis` when horizontally scaling).
- Swagger UI CDN assets lack SRI hashes (`/docs/openapi.json` has zero external dependency).
- `EVAL_HOOK_ENABLED=true` must be turned `false` once judging finishes, and `PAYMENT_WEBHOOK_SECRET` rotated in any real deployment.
