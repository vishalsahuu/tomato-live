# Tomato Live — Architecture & Design

This document explains the system architecture, data model, concurrency guarantees, scaling design (50,000 orders/day in one city), and engineering trade-offs for **Tomato Live**.

---

## 1. System Architecture

Tomato Live is structured as a clean, layered **modular monolith** (`routes → controllers → services → repositories`) with asynchronous background workers driven by Redis + BullMQ and real-time Server-Sent Events (SSE) fan-out over Redis Pub/Sub.

```mermaid
flowchart LR
  subgraph Clients["Actors & External Systems"]
    C["Customer Client / SSE"]
    R["Restaurant Portal"]
    D["Rider App (5s GPS pings)"]
    P["Payment Provider (HMAC Webhook)"]
    E["Automated Eval Harness"]
  end

  subgraph API["Tomato Live API (Express + TypeScript)"]
    MW["Helmet / CORS / RateLimit / JWT Auth / Zod"]
    CTRL["Controllers & SSE Gateway"]
    SVC["Domain Services\n(Orders, Payments, Locations, Dispatch, Surge, Support)"]
  end

  subgraph Async["Background Workers (BullMQ)"]
    DW["Dispatch Worker\n(Nearest + Route Batching + Surge)"]
    TW["Delayed Offer-Timeout Jobs (30s)"]
    MWK["Maintenance Worker\n(60s Offline Sweep, Recovery, 24h Idempotency Purge)"]
  end

  subgraph Data["Data & Messaging Layer"]
    PG[("PostgreSQL 16 + PostGIS 3.4\n(System of Record + GiST)")]
    RD[("Redis 7\n(GEO, Heartbeats, Cache, BullMQ, Pub/Sub)")]
  end

  C -->|REST + SSE| MW
  R -->|REST| MW
  D -->|REST every 5s| MW
  P -->|HMAC X-Signature raw body| CTRL
  E -->|/api/eval/actors| MW
  MW --> CTRL --> SVC

  SVC -->|Transactions & Row Locks| PG
  SVC -->|GEOADD / Cache / Publish| RD
  SVC -->|Enqueue READY dispatch| RD

  RD -->|Job Dispatch| DW
  RD -->|Delayed 30s| TW
  RD -->|Scheduled Cron| MWK

  DW -->|FOR UPDATE SKIP LOCKED| PG
  DW -->|GEOSEARCH + Pub/Sub| RD
  TW -->|DB-clock Expiry + Re-offer| PG
  MWK -->|Offline Sweep + Recovery| PG
  RD -->|Pub/Sub order:track:id| CTRL
```

### Module Boundaries

| Layer | Folder | Responsibility |
|---|---|---|
| Routes & Middleware | `src/routes/`, `src/middleware/` | Rate limiting, JWT verification, DB-backed RBAC, error formatting |
| Controllers | `src/controllers/` | Request parsing, response serialization, SSE streaming lifecycle |
| Services | `src/services/` | Order lifecycle, payment verification, GEO locations, surge pricing, dispatch & batching, tracking, grounded AI support |
| Repositories | `src/repositories/` | Parameterized Drizzle ORM / SQL data access helpers |
| Queues & Workers | `src/queues/`, `src/workers/` | BullMQ job producers, dispatch worker, timeout jobs, maintenance sweeper |
| Pure Domain Lib | `src/lib/` | Order state machine, HMAC signature verification, Haversine ETA, route-batching scorer, surge math, canonical request hash |
| Documentation | `src/docs/` | OpenAPI 3.0.3 spec & Swagger UI served at `/docs` |

---

## 2. Data Model (Entity-Relationship)

PostgreSQL 16 with PostGIS 3.4 is the single source of truth. Constraints (`UNIQUE`, `CHECK`, `FOREIGN KEY`, GiST spatial indexes, and partial indexes) live in versioned SQL migrations (`migrations/001_init.sql`, `migrations/002_phase2_history_and_tracking.sql`).

```mermaid
erDiagram
  users ||--o| customers : has
  users ||--o| restaurants : owns
  users ||--o| riders : operates
  users ||--o{ idempotency_records : scopes
  users ||--o{ order_status_history : acts

  customers ||--o{ orders : places
  restaurants ||--o{ orders : receives
  orders ||--|{ order_items : contains
  orders ||--o{ order_status_history : logs
  orders ||--o| payments : settles
  webhook_events ||--o| payments : triggers
  orders ||--o{ rider_offers : generates
  riders ||--o{ rider_offers : receives
  orders ||--o| dispatch_assignments : "assigned UNIQUE(order_id)"
  riders ||--o{ dispatch_assignments : carries
  riders ||--o| rider_locations : "last position"

  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    order_status status
    integer total
    geography delivery_location
    text dispatch_status
    timestamptz accepted_at
    timestamptz ready_at
    timestamptz picked_up_at
    timestamptz delivered_at
    timestamptz cancelled_at
  }

  riders {
    uuid id PK
    uuid user_id FK
    integer capacity "CHECK 1..10"
    boolean is_available
    boolean is_online
    timestamptz last_seen_at
  }

  rider_offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status "PENDING|ACCEPTED|REJECTED|EXPIRED"
    timestamptz expires_at
  }

  dispatch_assignments {
    uuid id PK
    uuid order_id UK "Guarantees 1 rider per order"
    uuid rider_id FK
  }

  payments {
    uuid id PK
    uuid order_id UK
    text event_id UK
    integer amount
    payment_status status "SUCCEEDED|REFUND_PENDING"
  }
```

### Key Indexes

- **Spatial (`GiST`)**: `restaurants_location_gix`, `rider_locations_gix` for PostGIS `ST_DWithin` fallback queries.
- **Hot dispatch & expiry (partial)**:
  - `riders_online_available_idx` (`WHERE is_online = true AND is_available = true`)
  - `riders_last_seen_idx` (`WHERE is_online = true`)
  - `rider_offers_pending_idx` (`WHERE status = 'PENDING'`)
  - `rider_offers_expiry_idx` (`WHERE status = 'PENDING'`)
  - `orders_dispatch_ready_idx` (`WHERE status = 'READY'`)
- **Read paths**: `orders_customer_idx`, `orders_restaurant_idx`, `order_status_history_order_idx`, `dispatch_assignments_rider_idx`.

---

## 3. Order Lifecycle & Payment Gate

```mermaid
stateDiagram-v2
  [*] --> PLACED: POST /api/orders (Idempotency-Key)
  PLACED --> ACCEPTED: Verified payment.succeeded webhook
  PLACED --> CANCELLED: Customer / Restaurant / Admin
  ACCEPTED --> READY: Restaurant / Admin (enqueues BullMQ dispatch)
  ACCEPTED --> CANCELLED: Restaurant / Admin (payment -> REFUND_PENDING)
  READY --> PICKED_UP: Assigned Rider / Admin
  READY --> CANCELLED: Admin (payment -> REFUND_PENDING, expires offers)
  PICKED_UP --> DELIVERED: Assigned Rider / Admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

- **Strict payment gate**: `checkTransition()` returns `PAYMENT_REQUIRED` (HTTP `409`) if anyone attempts `PLACED → ACCEPTED` without a verified `SUCCEEDED` payment record.
- **Webhook security**: Raw bytes are parsed before `express.json()` so HMAC-SHA256 covers exact received bytes (`<t>.<raw body>`). Stale/future timestamps outside `WEBHOOK_TOLERANCE_SECONDS` are rejected (`401`), mismatched amounts return `422` without recording the event (allowing provider retry), and duplicate `event_id` rows return `200 { duplicate: true }` idempotently.

---

## 4. Asynchronous Dispatch & Concurrency Protocol

```mermaid
sequenceDiagram
  autonumber
  participant Rest as Restaurant
  participant API as Express API
  participant DB as PostgreSQL
  participant Q as BullMQ (Redis)
  participant W as Dispatch Worker
  participant Rider as Rider App
  participant SSE as Customer SSE

  Rest->>API: POST /api/orders/:id/status { READY }
  API->>DB: Lock order, set status=READY, dispatch_status=PENDING, COMMIT
  API->>Q: Enqueue dispatch-order (jobId=dispatch-{orderId}-initial)
  API-->>Rest: 200 OK (never blocks on dispatch)

  Q->>W: Deliver job
  W->>Q: Compute Surge (demand/supply, 5s Redis cache)
  W->>Q: GEOSEARCH riders:geo within effectiveRadiusKm
  W->>DB: TX: Lock orders -> riders FOR UPDATE SKIP LOCKED
  Note over W,DB: Score idle riders + route-matched batched riders (cap >= 2)
  W->>DB: Insert rider_offers (status=PENDING, expires_at=NOW()+30s), COMMIT
  W->>Q: Schedule delayed offer-timeout job (30s)
  W->>SSE: Publish offer.created

  par Rider Accepts
    Rider->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>DB: TX: Lock orders -> riders -> rider_offers
    Note over API,DB: Check expires_at > NOW() (DB clock), no existing assignment, activeCount < capacity
    API->>DB: Mark ACCEPTED, expire competing offers, INSERT dispatch_assignments (UNIQUE order_id)
    API->>SSE: Publish rider.assigned + updated ETA
    API-->>Rider: 200 OK
  and 30s Timeout Fires (if not accepted)
    Q->>W: Deliver offer-timeout job
    W->>DB: TX: If still PENDING, mark EXPIRED & set dispatch_status=PENDING
    W->>Q: Re-enqueue dispatch-order for next nearest rider
  end
```

### Invariants & Failure-Mode Guarantees

1. **Zero double assignment**
   - Every mutation locks tables in the exact global order `orders → riders → rider_offers`, eliminating AB/BA deadlocks.
   - `dispatch_assignments.order_id` has a database-level `UNIQUE` constraint as the final hard guard.
   - Simultaneous accept requests result in exactly one `200 OK` and one `409 ORDER_ALREADY_ASSIGNED`.
   - Competing pending offers on the same order are expired atomically inside the winning transaction.
2. **Never exceeds rider capacity**
   - Capacity is checked inside the same transaction holding `FOR UPDATE` on the `riders` row (`COUNT(active READY/PICKED_UP assignments) < rider.capacity`).
   - Simultaneous acceptances of two orders by a `capacity=1` rider yield one `200 OK` and one `409 RIDER_AT_CAPACITY`.
3. **Never accepts an expired offer**
   - Expiry is evaluated against PostgreSQL's clock (`expires_at <= NOW()`), never the Node.js process clock, preventing clock-skew races.
4. **Duplicate jobs & crash recovery**
   - BullMQ uses deterministic `jobId` keys (`dispatch-<orderId>-<roundKey>`, `timeout-<offerId>`).
   - Inside the worker, if a live `PENDING` offer or assignment already exists, the job returns cleanly as a no-op.
   - A periodic maintenance sweeper (`sweepDispatchRecovery`) expires overdue offers and re-enqueues unassigned `READY` orders if a worker crashed or Redis dropped a job.

---

## 5. Bonus Features: Route Batching & Surge-Aware Assignment

1. **Route-based 2-order batching (`src/lib/geo.ts` → `evaluateRouteBatch`)**:
   - When a candidate rider carries `1` active order and has `capacity >= 2`, the dispatcher compares pickups and delivery headings.
   - Orders sharing a nearby pickup corridor (`<= 1.5 km`, widened to `2.5 km` under surge) **and** similar drop-off (`<= 2.5 km`, widened to `3.5 km`) or heading direction (cosine similarity `>= 0.5`) receive a scoring bonus so one rider can efficiently deliver both.
   - Non-matching active riders receive a penalty so idle riders are preferred when available.
   - Recorded transparently in `order_status_history` and published in `offer.created` events.
2. **Surge-aware dispatch (`src/lib/surge.ts`, `src/services/surge.ts`)**:
   - Computes real-time city demand/supply ratio (`READY unassigned orders / free online riders`), cached for `5s` in Redis.
   - Levels: `NORMAL` (`1.0x`), `MODERATE` (`1.25x`), `HIGH` (`1.5x`), `CRITICAL` (`2.0x`).
   - Dynamically expands search radius (`effectiveRadiusKm = min(50, baseRadiusKm * multiplier)`) and boosts route batching during `HIGH`/`CRITICAL` surge.
   - Exposed via `GET /api/dispatch/status` (non-PII aggregate metrics).
3. **Rate limiting**:
   - Dedicated auth limiter (`RATE_LIMIT_MAX`, default `100/min`) and API limiter (`API_RATE_LIMIT_MAX`, default `20,000/min`) with standard `RateLimit-*` headers.

---

## 6. Scaling Math (50,000 Orders/Day in One City)

- **Order throughput**: `50,000 / 86,400 ≈ 0.58 orders/sec` average; assuming a 5× dinner peak, `~3 orders/sec` peak (~180 orders/min).
- **Rider location writes** (assuming 500 concurrent active riders pinging every 5 seconds): `500 / 5 = 100 writes/sec`.
  - Handled via a single Redis pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `SETEX rider:pos:<id>`) — `O(log N)` memory writes (~0.2 ms each) — plus a single-row upsert into `rider_locations` (no unbounded GPS history table growth).
  - Nearest-rider lookups hit Redis `GEOSEARCH` first; PostGIS `ST_DWithin` with GiST index serves as fallback.
  - Restaurant coordinates are cached in Redis for 1 hour.
- **Verified locally**: Simulator (`npm run simulate`) processed **300 concurrent orders + 100 moving riders** (capacity 3) in **42.06s** with **300/300 assigned**, **0 duplicate assignments**, and **0 over-capacity riders** (webhook p95 `104ms`, create p95 `248ms`, READY p95 `353ms`, accept p95 `447ms`).

---

## 7. Grounded AI Support Architecture

`POST /api/support/ask` answers customer questions (`"Where is my order?"`, `"Why is my order late?"`, `"When will my order arrive?"`) strictly through deterministic backend tool calls:

1. `findLatestCustomerOrder` (when `orderId` is omitted by a customer)
2. `getOrderDetails` (with ownership/authorization enforcement)
3. `getOrderHistory` & `getOfferSummary`
4. `getTrackingSnapshot` (live rider GPS & computed ETA)
5. `classifyDelay` (`PAYMENT_PENDING`, `RESTAURANT_PREPARATION_DELAY`, `RIDER_AVAILABILITY_DELAY`, `RIDER_ACCEPTANCE_DELAY`, `DELIVERY_DELAY`, `ORDER_NOT_FOUND`, etc.)

It never fabricates status, rider coordinates, or ETA; missing or unauthorized orders return an explicit grounded message with `null` location/ETA.

---

## 8. Key Trade-offs & Future Improvements

| Choice | Trade-off | What We'd Do Next |
|---|---|---|
| **Modular monolith + BullMQ workers** | Simpler deployment and strong ACID transactions in one DB vs. independent microservice scaling | Split dispatch worker & SSE gateway into separate horizontal replicas sharing Redis/Postgres |
| **SSE over WebSockets** | Simpler HTTP/2-friendly uni-directional push with built-in `Last-Event-ID` reconnect | Add WebSocket channel for bi-directional rider telemetry & instant offer ACKs |
| **Haversine + average speed ETA** | Zero external API latency/cost, deterministic & honest | Integrate OSRM / Google Routes live traffic matrices cached per geohash cell |
| **Deterministic tool-grounded support** | Zero hallucination risk and instant response without LLM API dependency/cost | Optionally layer an LLM phrasing step strictly constrained to tool JSON outputs |
| **In-memory `express-rate-limit`** | Zero extra round-trips on a single instance | Attach `rate-limit-redis` when scaling across multiple API pods |
| **No menu catalog table** | Keeps order creation schema concise per brief | Add server-side `menu_items` pricing lookup before real production payments |
| **Single `rider_locations` row per rider** | Bounded storage & fast upserts | Archive sampled trajectories to TimescaleDB / object storage for analytics |
