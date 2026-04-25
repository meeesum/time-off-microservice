# Smoke scenarios

Manual end-to-end verification using `curl`. These mirror the verification
plan in the TRD.

## Prerequisites

```bash
# Terminal 1 — start MockHCM on :4001
npx ts-node test/mock-hcm/server.ts 4001

# Terminal 2 — start the service against MockHCM
PORT=3000 \
  HCM_BASE_URL=http://localhost:4001 \
  HCM_WEBHOOK_SECRET=dev-secret \
  npm run start

# Terminal 3 — seed an employee, location, and balance
sqlite3 ./data/time-off.sqlite <<'SQL'
INSERT INTO employees (externalEmployeeId, name, active) VALUES ('EMP1', 'Alice', 1);
INSERT INTO locations (externalLocationId, name) VALUES ('LOC1', 'HQ');
INSERT INTO time_off_balances (employeeId, locationId, leaveType, balanceDays, heldDays)
  VALUES (1, 1, 'VACATION', 10, 0);
SQL

# Seed MockHCM with the same balance so it accepts the deduction
curl -sX POST localhost:4001/control/set-balance \
  -H 'content-type: application/json' \
  -d '{"externalEmployeeId":"EMP1","externalLocationId":"LOC1","leaveType":"VACATION","balanceDays":10}'
```

## Scenario 1 — happy path APPROVED

```bash
curl -sX POST localhost:3000/requests \
  -H 'content-type: application/json' \
  -d '{"employeeId":1,"locationId":1,"leaveType":"VACATION",
       "startDate":"2026-05-01","endDate":"2026-05-02","days":2}' | jq

# expect: HTTP 201, status: APPROVED, hcmReference set
curl -s 'localhost:3000/balances?employeeId=1' | jq
# expect: balanceDays: 8, heldDays: 0, availableDays: 8
```

## Scenario 2 — overdraft rejected by local pre-check

```bash
curl -isX POST localhost:3000/requests \
  -H 'content-type: application/json' \
  -d '{"employeeId":1,"locationId":1,"leaveType":"VACATION",
       "startDate":"2026-06-01","endDate":"2026-06-30","days":99}'
# expect: HTTP 400, "insufficient balance ..."
curl -s 'localhost:3000/balances?employeeId=1' | jq
# expect: unchanged (8 / 0 / 8)
```

## Scenario 3 — HCM downtime → 202 → cron recovery

```bash
# Make MockHCM fail the next 3 calls
curl -sX POST localhost:4001/control/fail-next \
  -H 'content-type: application/json' -d '{"n":3}'

# Submit a request — expect HTTP 202 PENDING_HCM_SYNC
REQ=$(curl -sX POST localhost:3000/requests \
  -H 'content-type: application/json' \
  -d '{"employeeId":1,"locationId":1,"leaveType":"VACATION",
       "startDate":"2026-07-01","endDate":"2026-07-02","days":1}')
echo "$REQ" | jq
ID=$(echo "$REQ" | jq -r .id)

# heldDays should now reflect the in-flight reservation
curl -s 'localhost:3000/balances?employeeId=1' | jq

# Wait at most 30s for the cron to retry
sleep 35
curl -s "localhost:3000/requests/$ID" | jq
# expect: status APPROVED (the failNext counter has been spent and HCM accepts)
```

## Scenario 4 — webhook lowers balance below holds → CONFLICTED

```bash
# Park a request in PENDING_HCM_SYNC by stopping HCM cleanly:
# (control endpoint would be ideal; here we simulate by killing MockHCM)
# In practice: trigger fail-next then submit, as in scenario 3.

# Now POST a webhook lowering the balance:
curl -isX POST localhost:3000/hcm/balances \
  -H 'content-type: application/json' \
  -H 'x-hcm-secret: dev-secret' \
  -d '[{"employeeId":1,"locationId":1,"leaveType":"VACATION","balanceDays":0}]'
# expect: 201; results[0].status == "conflict"
#         results[0].conflictedRequestIds is a non-empty list

curl -s localhost:3000/admin/conflicts | jq
# expect: lists the CONFLICTED request(s)
```

## Scenario 5 — anniversary bonus (HCM → service webhook)

```bash
# Tell MockHCM to inject 5 bonus days AND post the webhook to us
curl -sX POST localhost:4001/control/anniversary-bonus \
  -H 'content-type: application/json' \
  -d '{"externalEmployeeId":"EMP1","externalLocationId":"LOC1",
       "leaveType":"VACATION","addDays":5,
       "employeeId":1,"locationId":1}' | jq

curl -s 'localhost:3000/balances?employeeId=1' | jq
# expect: balanceDays bumped by 5, heldDays preserved
```

## Scenario 6 — silent HCM (no validation), local pre-check still catches bad data

```bash
# Switch MockHCM to silent mode — it accepts everything
curl -sX POST localhost:4001/control/silent \
  -H 'content-type: application/json' -d '{"silent":true}'

# Submit a request for an employee that doesn't exist locally
curl -isX POST localhost:3000/requests \
  -H 'content-type: application/json' \
  -d '{"employeeId":9999,"locationId":1,"leaveType":"VACATION",
       "startDate":"2026-08-01","endDate":"2026-08-02","days":1}'
# expect: HTTP 400 — caught by the local pre-check, never reaches HCM

# Reset
curl -sX POST localhost:4001/control/silent \
  -H 'content-type: application/json' -d '{"silent":false}'
```

## Scenario 7 — cancel an approved request

```bash
# Approve a fresh request first
NEW=$(curl -sX POST localhost:3000/requests \
  -H 'content-type: application/json' \
  -d '{"employeeId":1,"locationId":1,"leaveType":"VACATION",
       "startDate":"2026-09-01","endDate":"2026-09-01","days":1}')
NID=$(echo "$NEW" | jq -r .id)

curl -sX POST "localhost:3000/requests/$NID/cancel" | jq
# expect: status CANCELLED; balance refunded
curl -s 'localhost:3000/balances?employeeId=1' | jq
```

## Smoke harness

```bash
# Health
curl -s localhost:3000/healthz
# Swagger UI
open http://localhost:3000/docs
```
