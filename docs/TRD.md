# Time-Off Microservice — Technical Requirements Document

## Executive summary

ReadyOn lets employees request time off, but HCM (Workday/SAP) is the source
of truth for balances. Balances drift between the two systems for legitimate
reasons (work-anniversary bonuses, annual rollover, manual adjustments) and
illegitimate ones (HCM occasionally accepts requests it shouldn't, the
network is unreliable). This service owns the request lifecycle and keeps a
local balance cache eventually consistent with HCM. The shape of the design
is a **saga**: each request goes through `PENDING_HCM_SYNC → APPROVED |
REJECTED | CONFLICTED | CANCELLED` via short DB transactions that bracket a
single idempotent HCM call. SQLite is used via `better-sqlite3` with WAL,
`busy_timeout`, and `BEGIN IMMEDIATE` so the single-writer property doesn't
become a foot-gun. When HCM is unreachable the request stays
`PENDING_HCM_SYNC`, the API returns `202 Accepted`, and an in-process
`@nestjs/schedule` cron retries with the request UUID as the
`Idempotency-Key` — at-least-once delivery to HCM, exactly-once effect on
the local balance.

---

## Architecture overview

```
┌──────────────┐  POST /requests           ┌─────────────────────────┐
│  ReadyOn UI  │ ────────────────────────▶ │  TimeOffController      │
└──────────────┘                           │  (NestJS, REST)         │
                                           └────────────┬────────────┘
                                                        ▼
                                           ┌─────────────────────────┐
                                           │  TimeOffService (saga)  │
                                           │  - reserve heldDays     │
                                           │  - call HCM (idempotent)│
                                           │  - settle / refund      │
                                           └─────┬─────────────┬─────┘
                                                 │             │
                                                 ▼             ▼
                                       ┌──────────────┐  ┌────────────┐
                                       │ SQLite (WAL) │  │ HcmClient  │
                                       │ TypeORM      │  │ (axios+CB) │
                                       └──────┬───────┘  └─────┬──────┘
                                              ▼                ▼
                                  ┌────────────────────┐  ┌──────────┐
                                  │ HcmSyncCronWorker  │  │   HCM    │
                                  │ (@nestjs/schedule) │  │ (mock)   │
                                  └────────┬───────────┘  └──────────┘
                                           │
                                           ▼
                                   POST /hcm/balances (inbound webhook)
                                   ┌─────────────────────────┐
                                   │ BalanceSyncController   │
                                   │ - HCM-wins overwrite    │
                                   │ - flag CONFLICTED       │
                                   └─────────────────────────┘
```

**Stack:** NestJS 10, TypeORM 0.3, `better-sqlite3` (synchronous SQLite
driver — pairs well with NestJS lifecycles), `@nestjs/schedule` for the
cron, `@nestjs/axios` for HCM calls, `opossum` for the circuit breaker,
`nock` for unit/integration HTTP mocking, an Express server for the e2e
MockHCM.

---

## Data model

| Entity | Key fields | Notes |
|---|---|---|
| `Employee` | `id`, `externalEmployeeId`, `name`, `active` | Mirrored from HCM. |
| `Location` | `id`, `externalLocationId`, `name` | Mirrored from HCM. |
| `TimeOffBalance` | `id`, `employeeId`, `locationId`, `leaveType`, `balanceDays`, `heldDays`, `hcmUpdatedAt`, `version` | Unique on `(employeeId, locationId, leaveType)`. `heldDays` tracks PENDING reservations so the visible balance is `balanceDays − heldDays`. `version` is TypeORM's optimistic-lock column. |
| `TimeOffRequest` | `id` (UUID — also the HCM `Idempotency-Key`), `employeeId`, `locationId`, `leaveType`, `startDate`, `endDate`, `days`, `status`, `hcmReference`, `failureReason`, `attempts`, `lastAttemptAt`, `createdAt`, `updatedAt` | Status enum: `PENDING_HCM_SYNC`, `APPROVED`, `REJECTED`, `CONFLICTED`, `CANCELLED`. |
| `HcmSyncLog` | `id`, `direction` (`OUT`/`IN`), `requestId`, `payload`, `responseStatus`, `responseBody`, `createdAt` | Audit trail — every HCM interaction is logged. |

**Why `heldDays`?** It cleanly separates "what HCM thinks you have" from
"what you can still spend right now," which makes the optimistic-reserve
pattern correct under concurrency. The visible balance shown in the UI is
`balanceDays − heldDays`.

---

## Request lifecycle (the saga)

```
              ┌─────────────────────┐
   POST /req  │ PENDING_HCM_SYNC    │
   ─────────▶ │ heldDays += days    │
              └──────┬──────┬───────┘
                     │      │
        HCM 200 OK   │      │ HCM 4xx (insufficient / invalid)
                     ▼      ▼
              ┌──────────┐ ┌──────────┐
              │ APPROVED │ │ REJECTED │
              │ heldDays │ │ heldDays │
              │   -=days │ │   -=days │
              │ balance  │ │ (refund) │
              │   -=days │ │          │
              └──────────┘ └──────────┘

   HCM unreachable (circuit open / 5xx)
              ──▶ stays PENDING_HCM_SYNC
                  cron worker retries with backoff
                  (max attempts → REJECTED + alert)
```

Each transition is its own short DB transaction. **No transaction is ever
held open across the HCM HTTP call.** That is the central correctness
invariant.

```ts
// Sketch — see src/requests/request.service.ts for the implementation.
async createRequest(dto) {
  // Tx 1 — reserve (milliseconds)
  const req = await runInImmediateTx(this.dataSource, async (em) => {
    await assertSufficient(em, dto);
    await em.increment(Balance, key, 'heldDays', dto.days);
    return em.save(Request, { ...dto, status: 'PENDING_HCM_SYNC' });
  });

  // HTTP — outside any DB tx
  const result = await this.hcm.submit(req);  // idempotent on req.id

  // Tx 2 — settle (milliseconds)
  return runInImmediateTx(this.dataSource, async (em) => {
    if (result.kind === 'APPROVED')   return settleApproved(em, req);
    if (result.kind === 'REJECTED')   return settleRejected(em, req);
    /* UNAVAILABLE */                 return leavePendingForCron(em, req);
  });
}
```

---

## API surface

| Method | Path | Caller | Purpose |
|---|---|---|---|
| `POST` | `/requests` | ReadyOn UI | Submit a new time-off request. Returns `201` (APPROVED), `202` (PENDING_HCM_SYNC — HCM unreachable), or `400` (validation / insufficient / HCM rejected). |
| `GET` | `/requests/:id` | UI | Fetch single request. |
| `GET` | `/requests?employeeId=&status=` | UI / manager | List, filterable. |
| `POST` | `/requests/:id/cancel` | UI | Employee cancels their PENDING/APPROVED request — fires reverse HCM call. |
| `GET` | `/balances?employeeId=` | UI | `balanceDays`, `heldDays`, `availableDays = balance − held` per location/leaveType. |
| `POST` | `/hcm/balances` | HCM (webhook) | Batch upsert. Authenticated by `x-hcm-secret` header. Triggers conflict reconciliation. |
| `GET` | `/admin/conflicts` | Manager | Lists `CONFLICTED` requests for manual resolution. |
| `GET` | `/healthz` | infra | Liveness. |

REST chosen over GraphQL: operations are CRUD-ish, the consumers are
well-known, and REST keeps the test surface small. Documented as OpenAPI
via `@nestjs/swagger` (served at `/docs`).

---

## Concurrency & SQLite specifics

These configuration details are load-bearing, not boilerplate.

1. **WAL mode + busy timeout** at startup (`src/common/pragmas.ts`):
   ```sql
   PRAGMA journal_mode=WAL;
   PRAGMA busy_timeout=5000;
   PRAGMA synchronous=NORMAL;
   PRAGMA foreign_keys=ON;
   ```
2. **`BEGIN IMMEDIATE` for write transactions.** TypeORM's default is
   `BEGIN DEFERRED`, which can fail mid-transaction with `SQLITE_BUSY` when
   a read upgrades to a write. `runInImmediateTx`
   (`src/common/transaction.helper.ts`) acquires the write lock up front so
   `busy_timeout` can do its job cleanly.
3. **No HTTP, no logging, no slow work inside transactions.** Transactions
   only touch the DB and complete in single-digit milliseconds.
4. **Single writer process.** No clustering of NestJS over the same SQLite
   file. If horizontal scale is needed, switch to Postgres rather than
   wrestle SQLite further.
5. **Optimistic concurrency on `TimeOffBalance`** via TypeORM's
   `@VersionColumn`. On concurrent updates the loser retries.

---

## HCM integration

### Outbound (ReadyOn → HCM)

- **Idempotency key.** The `TimeOffRequest.id` (UUID) is sent as
  `Idempotency-Key`. The MockHCM honors it (returns the original response
  on duplicate). This makes the cron retry safe.
- **Circuit breaker.** `opossum` wraps `HcmClient.submit`. On open circuit
  or repeated 5xx, the saga leaves the request in `PENDING_HCM_SYNC` and
  returns `202` to the caller — never a hung request.
- **Backoff.** Exponential ladder with ±20% jitter (1s, 4s, 15s, 60s,
  120s) inside the cron worker.
- **Cron worker.** `@Cron('*/30 * * * * *')` scans `PENDING_HCM_SYNC` rows
  whose `lastAttemptAt + backoff(attempts)` has elapsed, retries, and
  either settles or increments `attempts`. After `MAX_ATTEMPTS` (default 10)
  the request is moved to `REJECTED` with `failureReason='HCM_UNREACHABLE'`
  and surfaced to admins.
- **Defensive pre-checks.** Validate `employeeId`/`locationId` exist
  locally and `availableDays >= days` *before* the HCM call. HCM may not
  always reject invalid combinations (the "silent HCM" failure mode).

### Inbound (HCM → ReadyOn) — `POST /hcm/balances`

Payload:
```json
[{ "employeeId": 123, "locationId": 10, "leaveType": "VACATION",
   "balanceDays": 15.0, "updatedAt": "2026-04-01T00:00:00Z" }]
```

Reconciliation (**HCM always wins; flag conflicts for manual review**):

1. Authenticate via `x-hcm-secret` shared-secret header.
2. For each row, in its own short tx:
   - Upsert `TimeOffBalance.balanceDays` and `hcmUpdatedAt`.
   - **Do not touch `heldDays`** — local in-flight reservations remain.
   - If `balanceDays − heldDays < 0`, scan affected `PENDING_HCM_SYNC`
     requests (newest first) and mark them `CONFLICTED` until invariant
     holds. Each conflict refunds its own `heldDays`.
3. Append an `HcmSyncLog` entry for audit.
4. Return `200` with per-row `{ employeeId, locationId, leaveType, status:
   'ok'|'conflict', conflictedRequestIds }` so HCM gets a clean
   reconciliation report.

A nightly fallback (`@Cron('0 2 * * *')`) can pull full balances via the
HCM real-time API in case a webhook batch was missed — eventual-consistency
safety net. (Not in this deliverable; the hook is in place.)

### Crash safety — the request row IS the outbox

We do **not** add a separate `Outbox` table. The `TimeOffRequest` table
already plays that role:

- A row in `PENDING_HCM_SYNC` is durably committed *before* the HCM call.
- If the process crashes during the HCM call, on restart the cron picks up
  the row and retries.
- The retry is safe because the HCM call uses the request's UUID as
  `Idempotency-Key` — a duplicate POST returns the cached response.

→ **at-least-once delivery to HCM, exactly-once effect on local balance.**

This is a deliberate "outbox-lite". A full transactional outbox (separate
event table + relay) buys nothing extra here because there's only one
downstream and the request is the only event payload. Promotion to a real
outbox is a one-PR refactor if a second downstream (payroll, BI) is added.

---

## Test strategy

Run by `jest --projects` so each tier is independently invokable in CI.

### Tier 1 — Unit (`*.spec.ts`)

- Mock TypeORM repos via `getRepositoryToken()` (Nest's documented pattern).
- Mock `HcmClient` with Jest spies.
- Cover saga state transitions exhaustively: HCM-OK, HCM-rejected,
  HCM-network-error, HCM-timeout, validation failure, insufficient
  available, idempotency replay, circuit-open short-circuit.
- Target: ≥ 90% line/branch on `TimeOffService`, `BalanceService`, the
  cron worker, the conflict resolver.

### Tier 2 — In-memory integration (`*.int-spec.ts`)

- Boot the full NestJS app with `better-sqlite3` `:memory:`.
- HCM is mocked with `nock`.
- `supertest` against the live HTTP server.
- Scenarios:
  - Happy path POST `/requests` → 201, balance debited, log written.
  - Insufficient → 400, no DB mutation.
  - HCM rejects → 400, balance refunded, request `REJECTED`.
  - HCM 5xx → 202, request `PENDING_HCM_SYNC`, cron tick later flips to
    `APPROVED`.
  - Idempotency: cron retry of an already-processed request doesn't
    double-debit.
  - Webhook overrides local balance.
  - Webhook lowers below outstanding holds → request flagged `CONFLICTED`,
    admin endpoint lists it.

### Tier 3 — File-based concurrency (`*.concurrency-spec.ts`)

This tier exists *because `:memory:` doesn't reproduce `SQLITE_BUSY`*.

- DB is a real file (`./tmp/*.sqlite`) with WAL + `busy_timeout=5000`.
- 50 concurrent POST `/requests` for the same employee with balance = 5
  days → **exactly 5 approvals** and 45 clean rejections; no over-booking,
  no `SQLITE_BUSY` bubbling to the HTTP layer.
- A webhook batch firing in parallel with new requests doesn't corrupt
  `balanceDays` / `heldDays`.

### Tier 4 — Mock-HCM end-to-end (`*.e2e-spec.ts`)

- Standalone Express **MockHcm** server on a dynamic port. Honors
  `Idempotency-Key`, exposes test-only routes:
  - `POST /control/fail-next` — force the next N calls to 503.
  - `POST /control/anniversary-bonus` — inject balance change and POST
    webhook back to our service.
  - `POST /control/silent` — accept everything without validation.
- Scenarios:
  - Anniversary bonus webhook lifts the balance.
  - HCM downtime → 202 → cron eventually settles after MockHcm heals.
  - Silent HCM mode: invalid `(employee, location)` accepted by HCM, caught
    by our local pre-check.

### Coverage gates

`jest --coverage` with thresholds in `jest.config.js`: **branches 85,
functions 90, lines 90, statements 90.** CI (GitHub Actions) fails below
threshold and uploads the HTML report as an artifact.

---

## Repository structure

```
time-off-microservice/
├── src/
│   ├── main.ts
│   ├── app.module.ts
│   ├── common/
│   │   ├── pragmas.ts            # WAL + busy_timeout setup
│   │   ├── transaction.helper.ts # BEGIN IMMEDIATE wrapper
│   │   └── circuit-breaker.ts    # opossum config
│   ├── employees/
│   ├── locations/
│   ├── balances/
│   │   ├── balance.entity.ts
│   │   ├── balance.service.ts
│   │   ├── balance.controller.ts
│   │   └── balance-sync.controller.ts   # POST /hcm/balances
│   ├── requests/
│   │   ├── request.entity.ts
│   │   ├── request.service.ts           # the saga
│   │   ├── request.controller.ts
│   │   ├── admin.controller.ts
│   │   └── hcm-sync.worker.ts           # @nestjs/schedule cron
│   └── hcm/
│       ├── hcm.client.ts
│       ├── hcm-sync-log.entity.ts
│       └── hcm.module.ts
├── test/
│   ├── unit/                     # Tier 1
│   ├── integration/              # Tier 2 (:memory:)
│   ├── concurrency/              # Tier 3 (file + WAL)
│   ├── e2e/                      # Tier 4 (MockHcm)
│   └── mock-hcm/                 # standalone Express HCM simulator
├── docs/
│   ├── TRD.md
│   └── SMOKE.md
├── jest.config.js                # multi-project config
├── .github/workflows/ci.yml
└── README.md
```

---

## Alternatives considered

Each row: **Choice → Alternatives rejected → Why.** These are the
defend-in-review answers.

### 1. Saga of short transactions vs. long transaction

- **Chosen:** Short DB tx bracketing the HTTP call (Tx1 reserve → HTTP →
  Tx2 settle).
- **Rejected — long transaction wrapping the HCM call.** SQLite (even in
  WAL) allows only one writer at a time. Holding the write lock during a
  multi-second HCM call freezes the whole service.
- **Rejected — Temporal / NestJS CQRS Saga orchestrator.** Earns its keep
  with multiple downstreams or multi-day workflows. Here we have one
  downstream (HCM), sub-second steps; the orchestrator overhead exceeds its
  benefit. Our saga has the same shape — it just lives in service code.

### 2. Reservation model

- **Chosen:** Optimistic reserve via `heldDays` counter; refund on
  rejection.
- **Rejected — pessimistic.** Two parallel requests for the last N days
  both pre-check, both go to HCM, one fails. Worse UX than catching it
  locally with the held counter.
- **Rejected — single `balance` column atomically decremented.** Loses the
  "available vs. settled" distinction the UI needs ("you have 8 days, 2 are
  pending approval").

### 3. Async retry transport when HCM is unreachable

- **Chosen:** In-process `@nestjs/schedule` cron, scanning
  `PENDING_HCM_SYNC` rows.
- **Rejected — BullMQ + Redis.** Production-grade with DLQ and Bull Board,
  but pulls in Redis as a runtime + test dependency. For the scope here the
  operational surface is unjustified. Migration is one PR away.
- **Rejected — synchronous-only.** Violates "instant feedback under partial
  failure" and contradicts the spec's defensive posture.

### 4. Inbound webhook conflict policy

- **Chosen:** HCM wins; flag conflicting `PENDING` requests as
  `CONFLICTED` for an admin queue.
- **Rejected — auto-cancel.** Less manual work, but silently rejecting an
  approved request is a UX disaster.
- **Rejected — merge (re-apply local in-flight reservations on top of HCM
  value).** Most "accurate" but requires tracking which deductions HCM has
  already echoed back to avoid double-counting — a category of bug that's
  expensive to debug. Skipped under YAGNI.

### 5. Outbox flavor

- **Chosen:** Outbox-lite — the `TimeOffRequest` row is its own outbox
  entry; cron drains `PENDING_HCM_SYNC`.
- **Rejected — full transactional outbox + relay.** Same end-to-end
  guarantees, more boilerplate. Promotion path documented above.

### 6. Database

- **Chosen:** SQLite via `better-sqlite3`.
- **Rejected — Postgres.** Spec says SQLite. The design is engine-agnostic
  at the TypeORM layer; the single-writer-process limit is documented.
- **Rejected — `node-sqlite3` (async).** `better-sqlite3` is synchronous
  and faster for the small per-call workloads here; sync API also makes
  transaction scoping cleaner.

### 7. API style

- **Chosen:** REST + OpenAPI (`@nestjs/swagger`).
- **Rejected — GraphQL.** Endpoint set is small and operation-oriented;
  GraphQL adds resolver boilerplate and a wider attack surface.

### 8. Schema migrations

- **Chosen:** TypeORM `synchronize:true` for tests, `synchronize:false` for
  production with migrations as a follow-up. (Tests use disposable DBs.)
- **Rejected — `synchronize:true` everywhere.** Convenient in dev,
  documented as unsafe in prod.

### 9. HTTP mocking strategy

- **Chosen:** `nock` at unit/integration; small Express **MockHcm** at e2e.
- **Rejected — WireMock via Testcontainers.** Excellent at protocol
  fidelity but adds Docker as a test prerequisite. Nice-to-have, not
  required.

---

## Sources

- [SQLite Write-Ahead Logging](https://www.sqlite.org/wal.html) — single
  writer at a time, even in WAL.
- [SQLite forum — `:memory:` semantics](https://sqlite.org/forum/info/461653af585fb599)
  — local to connection, shared cache changes behavior.
- [Django ticket #29062](https://code.djangoproject.com/ticket/29062) —
  `:memory:` masks lock-contention bugs in real testing.
- [SQLite forum — BEGIN IMMEDIATE](https://sqlite.org/forum/forumpost/04ed1d235b)
  — required to avoid mid-transaction `SQLITE_BUSY` upgrades.
- [SQLite — busy_timeout](https://sqlite.org/c3ref/busy_timeout.html).
- [microservices.io — Saga pattern](https://microservices.io/patterns/data/saga.html)
  — short local transactions, every step has a timeout.
- [NestJS docs — testing with `getRepositoryToken()`](https://docs.nestjs.com/techniques/database#testing).
- [NestJS docs — task scheduling](https://docs.nestjs.com/techniques/task-scheduling).
- [WireMock + Testcontainers](https://wiremock.org/docs/solutions/testcontainers/)
  — protocol-level HCM mocking pattern (inspiration for the MockHCM).
