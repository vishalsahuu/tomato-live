# Tomato Live — Security Audit

**Audit Date:** 2026-12-25  
**Scope:** Authentication, authorization, input validation, webhook verification, database safety, SSE isolation, logging, secrets management, and supply-chain dependencies.

---

## Controls Verified (PASS)

| Control | Implementation | Verification Evidence |
|---|---|---|
| Password hashing | `bcryptjs` cost 12 + dummy hash timing equalization (`src/services/auth.ts`) | Verified in `tests/qa/auth.test.ts` |
| JWT security | HS256 explicit algorithm allowlist, startup rejects weak/placeholder `JWT_SECRET` (`src/config/env.ts`, `src/services/token.ts`) | Verified expired/tampered/invalid JWTs return `401` (`M1-01..05`) |
| Immediate revocation & RBAC | Live DB lookup of `role` and `is_active` on every request (`src/middleware/auth.ts`) | Verified deactivated user rejected `401` (`M1-15`) |
| Privilege escalation prevention | Public registration routes hardcode role; Zod `.strict()` rejects extra `role` field | Verified `400` on extra `role` (`M1-15`) |
| Cross-tenant isolation | `canAccess()` checks customer, restaurant, or assigned rider ownership; returns `404` to hide order existence | Verified in `auth.test.ts`, `tracking.test.ts`, `ai-support.test.ts` |
| SQL injection protection | Parameterized Drizzle ORM / `pg` queries everywhere; UUID validation on path params | Verified SQLi payloads rejected `400` or stored safely as literal text (`M1-14`) |
| Raw-body HMAC webhook | `express.raw({ type: () => true, limit: '100kb' })` mounted before `express.json()` (`src/app.ts:22`); `timingSafeEqual` + `±300s` replay guard | Verified missing, invalid, wrong-secret, whitespace-tampered, and stale signatures return `401` (`PAY-01..06`) |
| Webhook idempotency & amount check | Unique `event_id`, exact integer amount check, rollback on `422`/`404` for safe retry, `payment.failed` does not accept order | Verified 5 concurrent duplicates record strictly 1 payment (`PAY-07..13`) |
| Body size & NUL byte protection | `100kb` payload limit; iterative `containsNul()` prevents stack overflow & Postgres jsonb crashes | Verified in `tests/unit/docs.test.ts` & `api.test.ts` |
| Header redaction & safe DB logging | Pino redacts `authorization`, `x-signature`, `cookie`; `loggable()` strips Drizzle query params containing password hashes | Verified in `tests/unit/core.test.ts` & `src/config/logger.ts` |
| HTTP security headers | `helmet()`, `x-powered-by` disabled, explicit CORS origin allowlist, configurable `trust proxy` | `src/app.ts` |
| Container hardening | Multi-stage Dockerfile running as non-root `USER node`, `.dockerignore` excludes `.env`, `node_modules`, `.git` | `Dockerfile`, `.dockerignore` |
| Git & secret hygiene | `.env`, `*.zip`, `*.pdf`, `node_modules`, `dist` excluded via `.gitignore`; full git history clean | Verified via `git log` scan & remote GitHub audit |
| Prompt injection / AI data leak | Deterministic DB tools scoped to authenticated caller; no external LLM call | Verified cross-user prompt injection returns `ORDER_NOT_FOUND` with `null` GPS/ETA (`AI-01..10`) |

---

## Known Findings & Mitigations

| Severity | Finding | Current Mitigation / Risk | Recommendation |
|---|---|---|---|
| **Medium** | `EVAL_HOOK_ENABLED=true` allows unauthenticated token minting | Required only for local testing / automated competition evaluation | Keep `true` only during active evaluation; set `false` immediately after judging ends |
| **Medium** | `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` is a public test secret | Required by competition problem statement | Rotate to a strong private secret after evaluation |
| **Medium** | `npm audit --omit=dev` flagged 4 advisories (`zod <4.6.6` high, `bullmq`→`cron-parser`/`semver` moderate) | Request bodies capped at `100kb`; no user input passed to `cron-parser`/`semver` | Plan major-version upgrades (`zod@4`, `bullmq@6`) with full regression run post-submission |
| **Low** | Client-supplied item prices (no server-side menu catalog table) | Server computes `total` from item unit prices & quantities, rejects client `total` | Add server-side `menu_items` price lookup before real money payments |
| **Low** | Swagger UI CDN assets lack Subresource Integrity (`integrity`) hashes | Version pinned to `swagger-ui-dist@5.17.14` with page-scoped CSP | Add SRI hashes or bundle Swagger assets locally |
| **Low** | In-memory `express-rate-limit` per instance | Works cleanly on single-node deployments (`100/min` auth, `20000/min` API) | Attach `rate-limit-redis` when horizontally scaling across multiple instances |
| **Low** | Second `payment.succeeded` with a *different* `event_id` for an already paid order is silently ignored | Prevents double-accepting or corrupting `payments` (`UNIQUE(order_id)`) | Flag for refund alerting in real production |
| **Info** | `GET /api/dispatch/status` is public | Exposes only aggregate counts (no PII, IDs, or coordinates) | Restrict to `ADMIN` if commercial demand counts become sensitive |
