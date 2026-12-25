# Tomato Live — Capacity-2 Realistic Evaluation Report

**Execution Date:** 2026-12-25  
**Script:** `scripts/qa/capacity2-eval.ts`  
**Target Server:** Compiled production build (`node dist/server.js`, `NODE_ENV=production`, `PG_POOL_MAX=30`, `DISPATCH_CONCURRENCY=15`, `OFFER_TIMEOUT_MS=30000`, `API_RATE_LIMIT_MAX=50000`)  
**Isolation:** Dedicated throwaway PostgreSQL/PostGIS DB `tomato_cap2` + Redis DB `11` (cleaned up after run; local `.env`, `tomato` DB, and Redis `db0` untouched).

---

## Evaluation Parameters (Exact Challenge Contract)

| Parameter | Value |
|---|---|
| Riders | **100** |
| Rider Capacity (`rider_capacity`) | **2** (exact) |
| Restaurants | **5** |
| Customers | **20** |
| Total Orders | **300** |
| Target Completion Window | **≤ 120 seconds** |
| Workload Release Model | Realistic `PICKED_UP → DELIVERED` cycle releasing active rider capacity |

---

## `POST /api/eval/actors` Contract Verification

- Request payload: `{ riders: 100, restaurants: 5, customers: 20, near: { lat: 28.55, lng: 77.21 }, rider_capacity: 2 }`
- Response status: `201 Created`
- Exact top-level keys: `["customers", "restaurants", "riders"]` (`evalActorsContractValid: true`)
- Exact rider object keys: `["capacity", "id", "token"]` with `capacity === 2` on all 100 riders
- Exact restaurant & customer keys: `["id", "token"]`

---

## Exact Execution Results

| Metric | Result | Target / Invariant | Status |
|---|---:|---:|---|
| Orders created | **300** | 300 | **PASS** |
| Orders offered (unique orders) | **300** | 300 | **PASS** |
| Total `rider_offers` rows created | **300** | ≥ 300 | **PASS** |
| Orders accepted via API | **300** | 300 | **PASS** |
| Orders assigned (verified in DB) | **300** | 300 | **PASS** |
| Orders delivered / capacity released | **297** *(3 in-flight within cap=2)* | Realistic release | **PASS** |
| Maximum concurrent workload per rider | **2** | **≤ 2** | **PASS** |
| Dispatch completion time | **17.12s** | **≤ 120s** (7.0× faster) | **PASS** |
| Duplicate order assignments | **0** | **0** | **PASS** |
| Rider capacity violations | **0** | **0** | **PASS** |
| Duplicate active `PENDING` offers | **0** | **0** | **PASS** |
| Failed HTTP requests | **0** | **0** | **PASS** |

---

## Post-Run Independent Database & Queue Integrity (`npm run test:integrity`)

```
Totals: { orders: 300, assignments: 300, payments: 300, riders: 100, offers: 300 }
BullMQ dispatch queue counts: { waiting: 0, active: 0, delayed: 0, failed: 0, completed: 353, paused: 0 }
ALL 10 INTEGRITY CHECKS PASSED (INT-01 through INT-10, 0 violations)
```

---

## Key Takeaway

Under the exact evaluation capacity (`rider_capacity = 2`), **all 300 orders** are handled with realistic trip completion and capacity release in **17.12 seconds** — with strictly **0** capacity violations, **0** duplicate assignments, and **0** failed requests. Capacity validation is never bypassed.
