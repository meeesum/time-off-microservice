# Time-Off Microservice

A NestJS service that owns the time-off request lifecycle and keeps a local
balance cache consistent with HCM (Workday/SAP). Built on TypeORM +
`better-sqlite3` with a saga-shaped request flow, idempotent HCM calls,
in-process retry cron, and a circuit breaker around HCM.

The full design rationale lives in [`docs/TRD.md`](docs/TRD.md). Curl-based
smoke scenarios live in [`docs/SMOKE.md`](docs/SMOKE.md).

## Install

```bash
nvm use 20         # any Node >= 20 works; better-sqlite3 needs a native build
npm install
npm run build
```

## Run

```bash
# default: SQLite at ./data/time-off.sqlite, expects HCM at $HCM_BASE_URL
PORT=3000 HCM_BASE_URL=http://localhost:4001 HCM_WEBHOOK_SECRET=dev-secret npm run start
```

OpenAPI is served at `http://localhost:3000/docs`.

To boot a mock HCM next to the service:

```bash
npx ts-node test/mock-hcm/server.ts 4001
```

Environment variables:

| name | default | meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./data/time-off.sqlite` | SQLite file path |
| `HCM_BASE_URL` | `http://localhost:4001` | HCM endpoint |
| `HCM_WEBHOOK_SECRET` | `dev-secret` | Required `x-hcm-secret` header on `/hcm/balances` |
| `HCM_MAX_ATTEMPTS` | `10` | Cron retries before final-rejecting a `PENDING_HCM_SYNC` row |
| `HCM_TIMEOUT_MS` | (opossum default 8000) | HCM call timeout |

## Test

```bash
npm test                 # all four tiers + coverage gate
npm run test:unit        # Tier 1 — services & helpers w/ mocked repos
npm run test:integration # Tier 2 — full app, :memory: SQLite, nock
npm run test:concurrency # Tier 3 — file-based SQLite + WAL, parallel writers
npm run test:e2e         # Tier 4 — real Express MockHCM
npm run test:cov         # all + coverage HTML in ./coverage
```

Coverage thresholds (enforced): branches 85, functions 90, lines 90,
statements 90.

## Smoke quick reference

```bash
# 1. Submit a request — expect 201 APPROVED
curl -sX POST localhost:3000/requests \
  -H 'content-type: application/json' \
  -d '{"employeeId":1,"locationId":1,"leaveType":"VACATION","startDate":"2026-05-01","endDate":"2026-05-02","days":2}'

# 2. Read balance — should reflect the debit
curl -s 'localhost:3000/balances?employeeId=1'

# 3. HCM webhook — overrides balance
curl -sX POST localhost:3000/hcm/balances \
  -H 'content-type: application/json' \
  -H 'x-hcm-secret: dev-secret' \
  -d '[{"employeeId":1,"locationId":1,"leaveType":"VACATION","balanceDays":12}]'

# 4. List conflicts
curl -s localhost:3000/admin/conflicts
```

See [`docs/SMOKE.md`](docs/SMOKE.md) for the full sequence including
HCM-down → 202 → cron-recovery and HCM-overrides-into-conflict.

## Repository layout

```
src/
  app.module.ts          AppModule.register({...}) — composable
  main.ts                bootstrap(): pragmas + Swagger
  common/
    pragmas.ts           WAL + busy_timeout + foreign_keys
    transaction.helper.ts runInImmediateTx() — BEGIN IMMEDIATE wrapper
    circuit-breaker.ts   opossum config for the HCM client
  employees/, locations/ thin entity modules (mirrored from HCM)
  balances/
    balance.entity.ts    balanceDays / heldDays / version (optimistic lock)
    balance.service.ts   read & seed
    balance.controller.ts GET /balances
    balance-sync.controller.ts POST /hcm/balances (HCM-wins + conflict scan)
  requests/
    request.entity.ts    PENDING_HCM_SYNC | APPROVED | REJECTED | CONFLICTED | CANCELLED
    request.service.ts   the saga (Tx1 reserve → HCM → Tx2 settle)
    request.controller.ts POST /requests, GET /requests/:id, etc.
    admin.controller.ts  GET /admin/conflicts
    hcm-sync.worker.ts   @Cron('*/30 * * * * *') retry worker
  hcm/
    hcm.client.ts        axios + opossum + Idempotency-Key
    hcm-sync-log.entity.ts audit trail
test/
  unit/                  Tier 1 — *.spec.ts
  integration/           Tier 2 — *.int-spec.ts
  concurrency/           Tier 3 — *.concurrency-spec.ts
  e2e/                   Tier 4 — *.e2e-spec.ts
  mock-hcm/server.ts     Express simulator with control plane
docs/
  TRD.md                 Submitted design doc
  SMOKE.md               Curl scenarios
```

## Design highlights

- **Saga of short transactions.** The HCM HTTP call sits *between* two short
  DB transactions, never inside one. SQLite's single-writer property would
  otherwise stall the whole service.
- **`BEGIN IMMEDIATE`.** TypeORM's default `BEGIN DEFERRED` can fail
  mid-transaction with `SQLITE_BUSY`; `runInImmediateTx` grabs the write lock
  up front.
- **Outbox-lite.** The request row IS the outbox: a `PENDING_HCM_SYNC` row is
  durably committed before the HCM call. On crash the cron picks it up and
  retries with the same `Idempotency-Key` (the request UUID) — at-least-once
  delivery to HCM, exactly-once effect on local balance.
- **Circuit-breaker yields 202, not a hung request.** A tripped breaker leaves
  the request in `PENDING_HCM_SYNC` and returns 202 to the caller. The cron
  drives reconciliation.
- **HCM-wins reconciliation.** Inbound webhook overwrites `balanceDays`;
  in-flight `heldDays` are preserved. If the new balance can't cover the
  outstanding holds, the newest pending requests flip to `CONFLICTED` for the
  admin queue — never silently overwriting an approval.

See [`docs/TRD.md`](docs/TRD.md) for the full discussion including
alternatives considered.

## Scope notes

- **Manager-approval flow is intentionally out of scope.** The persona mentions
  managers approving requests, but this microservice owns the *balance integrity*
  contract — HCM is the source-of-truth validator. A `POST /requests/:id/manager-approve`
  endpoint that gates a request before the HCM call is a small additive change,
  but mixing it into the saga would conflate two concerns (workflow vs. system-of-record
  reconciliation). Left as a deliberate boundary.
- **No realtime "GET balance from HCM" passthrough.** Reads are served from the
  local cache, kept fresh by the inbound webhook + nightly fallback cron. The
  TRD's "Local cache vs. live HCM data" trade-off has the full reasoning.

## Proof of coverage

CI runs on every push and uploads the full coverage HTML as an artifact —
download from the latest green run on the
[Actions tab](https://github.com/meeesum/time-off-microservice/actions).
Locally, `npm run test:cov` writes the same report to `./coverage/lcov-report/index.html`.
