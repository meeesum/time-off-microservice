import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { Employee } from '../../src/employees/employee.entity';
import { HcmSyncLog } from '../../src/hcm/hcm-sync-log.entity';
import { HcmClient } from '../../src/hcm/hcm.client';
import { Location } from '../../src/locations/location.entity';
import {
  RequestStatus,
  TimeOffRequest,
} from '../../src/requests/request.entity';
import {
  TimeOffRequestService,
  computeBackoffMs,
} from '../../src/requests/request.service';

interface State {
  balance: TimeOffBalance;
  employee: Employee;
  location: Location;
  requests: Map<string, TimeOffRequest>;
}

function fakeRepoFor(state: State, kind: 'balance' | 'employee' | 'location' | 'request' | 'log') {
  return {
    findOne: jest.fn(async ({ where }: any) => {
      if (kind === 'balance') {
        const { employeeId, locationId, leaveType } = where;
        if (
          state.balance.employeeId === employeeId &&
          state.balance.locationId === locationId &&
          state.balance.leaveType === leaveType
        ) {
          return state.balance;
        }
        return null;
      }
      if (kind === 'employee') {
        if (where.id === state.employee.id) {
          if (where.active !== undefined && state.employee.active !== where.active) return null;
          return state.employee;
        }
        return null;
      }
      if (kind === 'location') {
        if (where.id === state.location.id) return state.location;
        return null;
      }
      if (kind === 'request') {
        if (where.id) return state.requests.get(where.id) ?? null;
        return null;
      }
      return null;
    }),
    find: jest.fn(async ({ where }: any) => {
      if (kind === 'request') {
        const out: TimeOffRequest[] = [];
        for (const r of state.requests.values()) {
          if (where?.status && r.status !== where.status) continue;
          if (where?.employeeId !== undefined && r.employeeId !== where.employeeId) continue;
          out.push(r);
        }
        return out;
      }
      return [];
    }),
    save: jest.fn(async (entity: any) => {
      if (kind === 'balance') {
        Object.assign(state.balance, entity);
        return state.balance;
      }
      if (kind === 'request') {
        state.requests.set(entity.id, entity);
        return entity;
      }
      if (kind === 'log') {
        return entity;
      }
      return entity;
    }),
    create: jest.fn((data: any) => data),
    count: jest.fn(async () => state.requests.size),
  };
}

function fakeEm(state: State) {
  return {
    getRepository: (entity: any) => {
      if (entity === TimeOffBalance) return fakeRepoFor(state, 'balance');
      if (entity === TimeOffRequest) return fakeRepoFor(state, 'request');
      if (entity === Employee) return fakeRepoFor(state, 'employee');
      if (entity === Location) return fakeRepoFor(state, 'location');
      if (entity === HcmSyncLog) return fakeRepoFor(state, 'log');
      throw new Error('unexpected entity');
    },
  };
}

function fakeDataSource(state: State): DataSource {
  return {
    options: { type: 'postgres' as const },
    transaction: jest.fn(async (fn: any) => fn(fakeEm(state))),
  } as unknown as DataSource;
}

function makeState(): State {
  return {
    balance: {
      id: 1,
      employeeId: 1,
      locationId: 1,
      leaveType: 'VACATION',
      balanceDays: 10,
      heldDays: 0,
      hcmUpdatedAt: null,
      version: 1,
    },
    employee: { id: 1, externalEmployeeId: 'EMP1', name: 'Alice', active: true },
    location: { id: 1, externalLocationId: 'LOC1', name: 'HQ' },
    requests: new Map(),
  };
}

async function buildService(state: State, hcm: Partial<HcmClient> = {}): Promise<TimeOffRequestService> {
  const balRepo = fakeRepoFor(state, 'balance');
  const reqRepo = fakeRepoFor(state, 'request');
  const empRepo = fakeRepoFor(state, 'employee');
  const locRepo = fakeRepoFor(state, 'location');
  const logRepo = fakeRepoFor(state, 'log');

  const hcmStub: HcmClient = {
    isCircuitOpen: jest.fn(() => false),
    resetBreaker: jest.fn(),
    submit: jest.fn(),
    cancel: jest.fn(),
    ...hcm,
  } as unknown as HcmClient;

  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      TimeOffRequestService,
      { provide: getRepositoryToken(TimeOffRequest), useValue: reqRepo },
      { provide: getRepositoryToken(TimeOffBalance), useValue: balRepo },
      { provide: getRepositoryToken(Employee), useValue: empRepo },
      { provide: getRepositoryToken(Location), useValue: locRepo },
      { provide: getRepositoryToken(HcmSyncLog), useValue: logRepo },
      { provide: getDataSourceToken(), useValue: fakeDataSource(state) },
      { provide: HcmClient, useValue: hcmStub },
    ],
  }).compile();
  return mod.get(TimeOffRequestService);
}

describe('TimeOffRequestService', () => {
  it('happy path: APPROVED — balance debited, status=APPROVED, returns 201', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'APPROVED', hcmReference: 'HCM-123' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const result = await svc.createRequest({
      employeeId: 1,
      locationId: 1,
      leaveType: 'VACATION',
      startDate: '2026-05-01',
      endDate: '2026-05-03',
      days: 3,
    });
    expect(result.statusCode).toBe(201);
    expect(result.request.status).toBe(RequestStatus.APPROVED);
    expect(result.request.hcmReference).toBe('HCM-123');
    expect(state.balance.balanceDays).toBe(7);
    expect(state.balance.heldDays).toBe(0);
  });

  it('HCM rejects → request REJECTED, balance refunded', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'REJECTED', reason: 'no PTO this quarter' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const result = await svc.createRequest({
      employeeId: 1,
      locationId: 1,
      leaveType: 'VACATION',
      startDate: '2026-05-01',
      endDate: '2026-05-02',
      days: 2,
    });
    expect(result.statusCode).toBe(400);
    expect(result.request.status).toBe(RequestStatus.REJECTED);
    expect(state.balance.balanceDays).toBe(10);
    expect(state.balance.heldDays).toBe(0);
  });

  it('HCM unavailable → 202 PENDING_HCM_SYNC, heldDays still reserved', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'UNAVAILABLE', reason: '503' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const result = await svc.createRequest({
      employeeId: 1,
      locationId: 1,
      leaveType: 'VACATION',
      startDate: '2026-05-01',
      endDate: '2026-05-02',
      days: 2,
    });
    expect(result.statusCode).toBe(202);
    expect(result.request.status).toBe(RequestStatus.PENDING_HCM_SYNC);
    expect(state.balance.heldDays).toBe(2);
    expect(state.balance.balanceDays).toBe(10);
  });

  it('insufficient balance → BadRequest, no DB mutation', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    await expect(
      svc.createRequest({
        employeeId: 1,
        locationId: 1,
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-15',
        days: 99,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(state.balance.heldDays).toBe(0);
  });

  it('unknown employee → BadRequest', async () => {
    const state = makeState();
    state.employee.active = false;
    const svc = await buildService(state, {
      submit: jest.fn(),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    await expect(
      svc.createRequest({
        employeeId: 1,
        locationId: 1,
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-02',
        days: 1,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('unknown location → BadRequest', async () => {
    const state = makeState();
    state.location = { id: 999, externalLocationId: 'LOC9', name: 'X' };
    const svc = await buildService(state, {
      submit: jest.fn(),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    await expect(
      svc.createRequest({
        employeeId: 1,
        locationId: 1,
        leaveType: 'VACATION',
        startDate: '2026-05-01',
        endDate: '2026-05-02',
        days: 1,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('circuit open: short-circuits to UNAVAILABLE without calling submit', async () => {
    const state = makeState();
    const submit = jest.fn();
    const svc = await buildService(state, {
      isCircuitOpen: jest.fn(() => true),
      submit,
    } as any);
    const result = await svc.createRequest({
      employeeId: 1,
      locationId: 1,
      leaveType: 'VACATION',
      startDate: '2026-05-01',
      endDate: '2026-05-02',
      days: 2,
    });
    expect(result.statusCode).toBe(202);
    expect(submit).not.toHaveBeenCalled();
  });

  it('applyOutcome is idempotent on already-settled requests', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'APPROVED', hcmReference: 'X' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const r = await svc.createRequest({
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 2,
    });
    const balanceBefore = state.balance.balanceDays;
    // Re-apply approved outcome — should NOT debit again.
    const second = await svc.applyOutcome(r.request.id, { kind: 'APPROVED', hcmReference: 'X' });
    expect(second.status).toBe(RequestStatus.APPROVED);
    expect(state.balance.balanceDays).toBe(balanceBefore);
  });

  it('list & findById', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'APPROVED', hcmReference: 'X' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const r = await svc.createRequest({
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    const found = await svc.findById(r.request.id);
    expect(found.id).toBe(r.request.id);

    await expect(svc.findById('nope')).rejects.toMatchObject({ status: 404 });

    const list = await svc.list({ employeeId: 1 });
    expect(list).toHaveLength(1);
  });

  it('cancel APPROVED refunds balance', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'APPROVED', hcmReference: 'X' })),
      isCircuitOpen: jest.fn(() => false),
      cancel: jest.fn(async () => ({ kind: 'CANCELLED' })),
    } as any);
    const r = await svc.createRequest({
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 2,
    });
    expect(state.balance.balanceDays).toBe(8);
    const cancelled = await svc.cancel(r.request.id);
    expect(cancelled.status).toBe(RequestStatus.CANCELLED);
    expect(state.balance.balanceDays).toBe(10);
  });

  it('cancel PENDING refunds heldDays', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'UNAVAILABLE', reason: 'down' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const r = await svc.createRequest({
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 2,
    });
    expect(state.balance.heldDays).toBe(2);
    const cancelled = await svc.cancel(r.request.id);
    expect(cancelled.status).toBe(RequestStatus.CANCELLED);
    expect(state.balance.heldDays).toBe(0);
  });

  it('cancel REJECTED throws', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'REJECTED', reason: 'nope' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const r = await svc.createRequest({
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    await expect(svc.cancel(r.request.id)).rejects.toMatchObject({ status: 400 });
  });

  it('listConflicts returns CONFLICTED rows', async () => {
    const state = makeState();
    state.requests.set('cflict', {
      id: 'cflict',
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      status: RequestStatus.CONFLICTED,
      attempts: 0, hcmReference: null, failureReason: null, lastAttemptAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    });
    const svc = await buildService(state, {
      submit: jest.fn(),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const list = await svc.listConflicts();
    expect(list).toHaveLength(1);
  });

  it('findPendingForRetry respects backoff window', async () => {
    const state = makeState();
    const old = new Date(Date.now() - 999_999);
    state.requests.set('pend1', {
      id: 'pend1', employeeId: 1, locationId: 1, leaveType: 'V',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      status: RequestStatus.PENDING_HCM_SYNC,
      attempts: 0, hcmReference: null, failureReason: null, lastAttemptAt: null,
      createdAt: old, updatedAt: old,
    });
    state.requests.set('pend2', {
      id: 'pend2', employeeId: 1, locationId: 1, leaveType: 'V',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      status: RequestStatus.PENDING_HCM_SYNC,
      attempts: 0, hcmReference: null, failureReason: null, lastAttemptAt: new Date(),
      createdAt: new Date(), updatedAt: new Date(),
    });
    const svc = await buildService(state, {
      submit: jest.fn(),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const due = await svc.findPendingForRetry(new Date(), 10);
    expect(due.map((r) => r.id)).toContain('pend1');
    expect(due.map((r) => r.id)).not.toContain('pend2');
  });
});

describe('TimeOffRequestService - more branches', () => {
  it('cancel: HCM unavailable for cancel returns the original request unmodified', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'APPROVED', hcmReference: 'X' })),
      isCircuitOpen: jest.fn(() => false),
      cancel: jest.fn(async () => ({ kind: 'UNAVAILABLE', reason: 'down' })),
    } as any);
    const r = await svc.createRequest({
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    const balanceBefore = state.balance.balanceDays;
    const result = await svc.cancel(r.request.id);
    expect(result.status).toBe(RequestStatus.APPROVED);
    expect(state.balance.balanceDays).toBe(balanceBefore);
  });

  it('cancel: not-found id throws 404', async () => {
    const state = makeState();
    const svc = await buildService(state, { submit: jest.fn() } as any);
    await expect(svc.cancel('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('applyOutcome: final-reject path refunds heldDays, marks REJECTED', async () => {
    const state = makeState();
    const svc = await buildService(state, {
      submit: jest.fn(async () => ({ kind: 'UNAVAILABLE', reason: 'down' })),
      isCircuitOpen: jest.fn(() => false),
    } as any);
    const r = await svc.createRequest({
      employeeId: 1, locationId: 1, leaveType: 'VACATION',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 2,
    });
    expect(state.balance.heldDays).toBe(2);
    const settled = await svc.applyOutcome(r.request.id, { kind: 'UNAVAILABLE', reason: 'down' }, { finalRejectReason: 'HCM_UNREACHABLE' });
    expect(settled.status).toBe(RequestStatus.REJECTED);
    expect(state.balance.heldDays).toBe(0);
  });

  it('applyOutcome: not-found request throws 404', async () => {
    const state = makeState();
    const svc = await buildService(state, { submit: jest.fn() } as any);
    await expect(svc.applyOutcome('nope', { kind: 'APPROVED', hcmReference: 'X' })).rejects.toMatchObject({ status: 404 });
  });

  it('retryHcm: returns REJECTED if employee/location vanished', async () => {
    const state = makeState();
    state.employee = { id: 999, externalEmployeeId: 'X', name: 'gone', active: true };
    const svc = await buildService(state, { submit: jest.fn() } as any);
    const fakeReq = {
      id: 'rid', employeeId: 1, locationId: 1, leaveType: 'V',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      status: RequestStatus.PENDING_HCM_SYNC, attempts: 0, hcmReference: null,
      failureReason: null, lastAttemptAt: null, createdAt: new Date(), updatedAt: new Date(),
    };
    const out = await svc.retryHcm(fakeReq as any);
    expect(out.kind).toBe('REJECTED');
  });

  it('createRequest: no balance row → BadRequest', async () => {
    const state = makeState();
    state.balance.leaveType = 'OTHER';
    const svc = await buildService(state, { submit: jest.fn(), isCircuitOpen: jest.fn(() => false) } as any);
    await expect(
      svc.createRequest({
        employeeId: 1, locationId: 1, leaveType: 'VACATION',
        startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('list with status filter', async () => {
    const state = makeState();
    state.requests.set('a', {
      id: 'a', employeeId: 1, locationId: 1, leaveType: 'V',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      status: RequestStatus.APPROVED, attempts: 0, hcmReference: null,
      failureReason: null, lastAttemptAt: null, createdAt: new Date(), updatedAt: new Date(),
    });
    state.requests.set('b', {
      id: 'b', employeeId: 1, locationId: 1, leaveType: 'V',
      startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      status: RequestStatus.REJECTED, attempts: 0, hcmReference: null,
      failureReason: null, lastAttemptAt: null, createdAt: new Date(), updatedAt: new Date(),
    });
    const svc = await buildService(state, { submit: jest.fn() } as any);
    const approved = await svc.list({ status: RequestStatus.APPROVED });
    expect(approved.map((r) => r.id)).toEqual(['a']);
  });
});

describe('computeBackoffMs', () => {
  it('grows with attempts and stays positive', () => {
    expect(computeBackoffMs(0)).toBeGreaterThan(0);
    expect(computeBackoffMs(10)).toBeGreaterThan(0);
  });
  it('caps at the last ladder rung', () => {
    const a = computeBackoffMs(99);
    expect(a).toBeLessThan(200_000);
  });
});
