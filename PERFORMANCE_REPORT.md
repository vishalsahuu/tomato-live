# Tomato Live — Performance & Stress Test Report

**Execution Date:** 2026-12-25  
**Target Server:** Compiled production build (`node dist/server.js`), `NODE_ENV=production`, `LOG_LEVEL=warn`, `PG_POOL_MAX=30`, `DISPATCH_CONCURRENCY=15`, `API_RATE_LIMIT_MAX=50000`, `OFFER_TIMEOUT_MS=30000`  
**Infrastructure:** Local Docker `postgis/postgis:16-3.4` + `redis:7-alpine` (`tomato_stress` DB + Redis DB `15`)  
**Tool:** `npm run test:stress` (`scripts/qa/stress-suite.ts`) + `npm run test:integrity` (`scripts/qa/verify-db-integrity.ts`)

---

## Summary Across All 5 Stress Workloads

| Workload | Duration | Total Req | OK | Failed | RPS | Orders Created / Assigned | Dups | Over-Cap | Dup Pending | Queue Failed | Status |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **Test 1:** Normal (`100` riders, `200` orders, cap `2`, conc `20`) | `42.18s` | 2,700 | 2,700 | **0** | 64.0 | 200 / **200** | **0** | **0** | **0** | **0** | **PASS** |
| **Test 2:** Evaluation (`100` riders, `300` orders, cap `3`, conc `30`) | `45.44s` | 3,200 | 3,200 | **0** | 70.4 | 300 / **300** | **0** | **0** | **0** | **0** | **PASS** |
| **Test 3:** Burst (`100` riders, `300` orders, cap `3`, conc `60`) | `42.62s` | 3,100 | 3,100 | **0** | 72.7 | 300 / **300** | **0** | **0** | **0** | **0** | **PASS** |
| **Test 4:** Location (`100` riders, 5s pings, ~2 min) | `116.53s` | 2,400 | 2,400 | **0** | 20.6 | — | — | — | — | — | **PASS** |
| **Test 5:** Sustained (continuous full lifecycle, 5 min) | `301.73s` | 9,225 | 9,225 | **0** | 30.6 | 615 / **615** | **0** | **0** | **0** | **0** | **PASS** |
| **Cumulative Totals** | **548.50s** | **20,625** | **20,625** | **0** | — | **1,415 / 1,415** | **0** | **0** | **0** | **0** | **PASS** |

---

## Latency Breakdown (Milliseconds)

### Test 1: Normal Workload (`200` orders, `100` riders, cap `2`, concurrency `20`)
| Operation | Count | OK | Failed | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|
| Order Create | 200 | 200 | 0 | 86 | 252 | 312 | 315 |
| Payment Webhook | 200 | 200 | 0 | 43 | 69 | 76 | 77 |
| Mark READY (+ Enqueue) | 200 | 200 | 0 | 170 | 375 | 436 | 534 |
| Offer Accept | 200 | 200 | 0 | 93 | 416 | 552 | 766 |
| Rider Location Ping | 1,900 | 1,900 | 0 | 85 | 302 | 507 | 796 |

Client RSS: `277.5 MB` | Heap used: `104.4 MB` | CPU user/sys: `5,266 ms / 1,640 ms`

### Test 2: Evaluation Workload (`300` orders, `100` riders, cap `3`, concurrency `30`) — Target `< 120s`
| Operation | Count | OK | Failed | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|
| Order Create | 300 | 300 | 0 | 137 | 200 | 280 | 298 |
| Payment Webhook | 300 | 300 | 0 | 63 | 82 | 92 | 93 |
| Mark READY (+ Enqueue) | 300 | 300 | 0 | 202 | 288 | 297 | 298 |
| Offer Accept | 300 | 300 | 0 | 222 | 491 | 588 | 623 |
| Rider Location Ping | 2,000 | 2,000 | 0 | 88 | 335 | 488 | 1,103 |

Client RSS: `264.3 MB` | Heap used: `87.0 MB` | CPU user/sys: `5,641 ms / 1,109 ms`

### Test 3: Burst Workload (`300` orders, `100` riders, cap `3`, concurrency `60`)
| Operation | Count | OK | Failed | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|
| Order Create | 300 | 300 | 0 | 190 | 250 | 286 | 305 |
| Payment Webhook | 300 | 300 | 0 | 93 | 128 | 144 | 145 |
| Mark READY (+ Enqueue) | 300 | 300 | 0 | 250 | 326 | 357 | 365 |
| Offer Accept | 300 | 300 | 0 | 239 | 487 | 564 | 680 |
| Rider Location Ping | 1,900 | 1,900 | 0 | 83 | 288 | 472 | 740 |

Client RSS: `226.9 MB` | Heap used: `100.4 MB` | CPU user/sys: `5,125 ms / 1,031 ms`

### Test 4: Location Workload (`100` riders, 5-second interval, ~2 minutes)
| Operation | Count | OK | Failed | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|
| Rider Location Ping | 2,400 | 2,400 | 0 | 65 | 171 | 199 | 215 |

Client RSS: `145.6 MB` | Heap used: `43.8 MB` | CPU user/sys: `3,484 ms / 1,047 ms`

### Test 5: Sustained 5-Minute Workload (`50` riders, rotating full deliveries)
| Operation | Count | OK | Failed | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|---:|---:|
| Order Create | 615 | 615 | 0 | 23 | 36 | 74 | 126 |
| Payment Webhook | 615 | 615 | 0 | 23 | 43 | 78 | 111 |
| Mark READY (+ Enqueue) | 615 | 615 | 0 | 39 | 64 | 99 | 111 |
| Offer Accept | 615 | 615 | 0 | 71 | 123 | 153 | 184 |
| Pick Up + Deliver (combined) | 615 | 615 | 0 | 69 | 101 | 162 | 213 |
| Rider Location Ping | 6,150 | 6,150 | 0 | 67 | 136 | 157 | 185 |

Client RSS: `204.0 MB` | Heap used: `67.6 MB` | CPU user/sys: `11,954 ms / 2,187 ms`

---

## Independent Database & BullMQ Integrity Verification (Post-Stress)

Executed after all 5 workloads against `tomato_stress` (`1,415` orders, `1,415` assignments, `1,415` payments, `450` riders, `1,426` offers):

- **BullMQ queue counts:** `waiting=0`, `active=0`, `delayed=0`, `failed=0`, `completed=500` (capped by `removeOnComplete: 500`), `paused=0`
- **All 10 SQL invariants:** `0` violations across every check (`INT-01` through `INT-10`).

---

## SSE Concurrency Verification

In `tests/qa/tracking.test.ts` (`TRK-10`): **100 simultaneous SSE clients** connected to `GET /api/orders/:id/track`, received the initial `snapshot`, and **100 / 100** received the subsequent live `rider.location` event over **1 shared multiplexed Redis Pub/Sub subscriber** (`1,619 ms` total test duration).

---

## Observed Bottlenecks & Scaling Recommendations (50k Orders/Day+)

- **50,000 orders/day target:** `~0.58 orders/sec` average, `~3 orders/sec` dinner peak (5×). This single-node setup sustained **2.04 orders/sec full end-to-end delivery lifecycle** for 5 minutes and **~7 orders/sec dispatch bursts** with 0 errors and sub-150ms p95 latencies under normal sustained load.
- **Note on capacity:** Running 300 simultaneous orders with 100 riders without delivering requires `SIM_RIDER_CAPACITY >= 3`.
- **Single-process workers:** API server and BullMQ workers run in one Node process; split workers into separate replicas when scaling across multiple cities.
- **Active order coords lookup:** `updateRiderLocation` queries Postgres for active order coordinates on each 5s ping; cache active delivery coordinates in Redis to further cut DB read load under very high active rider counts.
- **Multi-instance rate limiting:** Switch `express-rate-limit` to `rate-limit-redis` before scaling horizontally beyond 1 API pod.
