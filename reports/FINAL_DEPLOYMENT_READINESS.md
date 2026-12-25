# Tomato Live — Final Deployment Readiness Decision

**Date:** 2026-12-25  
**Verdict:** ## ✅ **READY FOR DEPLOYMENT** *(with documented Round 2 caveats below)*

---

## Final Regression Evidence (Executed After All Fixes)

All runs executed on isolated throwaway Docker PostgreSQL 16 + PostGIS 3.4 & Redis 7 instances (subsequently dropped/flushed; local `.env`, `tomato` DB, and Redis `db0` untouched).

| Check / Suite | Result | Status |
|---|---|---|
| `npm run lint -- --max-warnings=0` | Exit 0 (0 errors, 0 warnings) | **PASS** |
| `npm run typecheck` | Exit 0 | **PASS** |
| `npm run build` | Exit 0 | **PASS** |
| `npm run migrate:prod` × 2 (`001`–`004`) | Exit 0 (idempotent) | **PASS** |
| `npm run test:unit` (3 files, 9 suites) | **25 / 25 passed** | **PASS** |
| `npm run test:integration` (3 files) | **33 / 33 passed** (`24.47s`) | **PASS** |
| `npm run test:qa` (12 files, incl. `price-tampering` & 100 SSE) | **33 / 33 passed** (`45.35s`) | **PASS** |
| `npm run test:integrity` (post-QA) | **10 / 10 passed** (0 violations) | **PASS** |
| **Capacity-2 Eval** (100 riders, cap=2, 300 orders) | **17.12s**, **300/300** assigned, **297** delivered, max load **2**, **0** dups, **0** over-cap, **0** fail | **PASS** |
| **Worker `SIGKILL` Crash Recovery** | Killed PID `9804` mid-burst → restarted → **15/15** recovered & assigned, **0** lost, **0** dups, **0** over-cap | **PASS** |
| **Total Automated Tests** | **91 / 91 passed, 0 failed, 0 skipped** | **PASS** |

### Full 5-Workload Stress Regression (`npm run test:stress`, compiled `node dist/server.js`)

| Workload | Duration | Requests (OK/Total) | RPS | Assigned | Location p95 | Dups / Over-Cap / Dup Pending |
|---|---:|---:|---:|---:|---:|---:|
| Normal (`100` riders, `200` orders, cap `2`) | `69.33s` | 4,400 / 4,400 | 63.5 | 200 / 200 | 156ms | 0 / 0 / 0 |
| Eval (`100` riders, `300` orders, cap `3`) | **`40.46s`** | 3,200 / 3,200 | 79.1 | 300 / 300 | 206ms | 0 / 0 / 0 |
| Burst (`100` riders, `300` orders, conc `60`) | **`41.09s`** | 3,300 / 3,300 | 80.3 | 300 / 300 | 208ms | 0 / 0 / 0 |
| Location (`100` riders, 5s pings, ~2 min) | `116.24s` | 2,400 / 2,400 | 20.6 | — | **118ms** *(down from 171ms)* | — |
| Sustained 5 min (full lifecycle) | `302.14s` | 9,675 / 9,675 | 32.0 | 645 / 645 | **108ms** | 0 / 0 / 0 |
| **Cumulative Total** | **569.26s** | **22,975 / 22,975 (0 fail)** | — | **1,445 / 1,445** | — | **0 / 0 / 0** |

Post-stress `npm run test:integrity` (`1,445` orders, `1,445` assignments, `1,445` payments, `450` riders, `1,456` offers): **10 / 10 PASS** (`waiting=0, active=0, delayed=0, failed=0, completed=500`).

---

## Pre-Deployment Checklist (Required When Deploying)

- [ ] Commit & push all verified changes (after user approval) to GitHub `main`
- [ ] Provision **PostgreSQL 16 + PostGIS 3.4** and **Redis 7** on Railway / Render
- [ ] Set required env vars:
  - `NODE_ENV=production`
  - `DATABASE_URL`, `REDIS_URL`
  - `JWT_SECRET` (new random 64-char hex string)
  - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` *(required by challenge evaluator; rotate after judging)*
  - `EVAL_HOOK_ENABLED=true` *(required during evaluation; set `false` after judging ends)*
  - `TRUST_PROXY=1`
  - `API_RATE_LIMIT_MAX=20000`
- [ ] Build & migrate: `npm run build && npm run migrate:prod` (runs `001`–`004`)
- [ ] Start server: `npm start`
- [ ] Verify `/health` returns `{ "status": "ok", "postgres": "up", "redis": "up" }` and `/docs` loads cleanly in an **incognito window**
- [ ] Add GitHub repository "About" description
- [ ] Submit before **Sun 27 Dec 2026, 11:59 PM IST** (keep live until **31 Jan**)

---

## Documented Non-Blocking Caveats

1. `npm audit --omit=dev` shows 4 advisories (`zod@3.25.76` high, `bullmq@5.81.6` moderate transitive) — all require semver-major upgrades; deferred safely to avoid breaking API changes pre-submission.
2. `POST /api/support/ask` is deterministic multi-intent tool calling (no external LLM agent), transparently documented.
3. `Idempotency-Key` remains optional on `POST /api/orders` to preserve caller compatibility; strict idempotency enforced whenever provided.
4. `menu_items` server-side pricing enforces `422 PRICE_MISMATCH` whenever catalog rows exist for a restaurant; empty-catalog restaurants remain compatible with `POST /api/eval/actors`.
5. Redis Pub/Sub SSE streaming provides fresh DB snapshots on reconnect (`Last-Event-ID`), not persistent event replay.
