import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { BalanceSyncController, HCM_WEBHOOK_SECRET } from '../../src/balances/balance-sync.controller';
import { HcmSyncLog } from '../../src/hcm/hcm-sync-log.entity';
import { RequestStatus, TimeOffRequest } from '../../src/requests/request.entity';

describe('BalanceSyncController', () => {
  function fixture() {
    const balances: TimeOffBalance[] = [
      { id: 1, employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 10, heldDays: 3, hcmUpdatedAt: null, version: 1 },
    ];
    const requests: TimeOffRequest[] = [
      {
        id: 'pending-newer', employeeId: 1, locationId: 1, leaveType: 'V',
        startDate: '2026-05-10', endDate: '2026-05-12', days: 2,
        status: RequestStatus.PENDING_HCM_SYNC, attempts: 0, hcmReference: null, failureReason: null,
        lastAttemptAt: null, createdAt: new Date('2026-05-02'), updatedAt: new Date(),
      },
      {
        id: 'pending-older', employeeId: 1, locationId: 1, leaveType: 'V',
        startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
        status: RequestStatus.PENDING_HCM_SYNC, attempts: 0, hcmReference: null, failureReason: null,
        lastAttemptAt: null, createdAt: new Date('2026-05-01'), updatedAt: new Date(),
      },
    ];
    const balRepo = {
      findOne: jest.fn(async ({ where }: any) =>
        balances.find((b) => b.employeeId === where.employeeId && b.locationId === where.locationId && b.leaveType === where.leaveType) ?? null,
      ),
      save: jest.fn(async (b: TimeOffBalance) => {
        const i = balances.findIndex((x) => x.id === b.id);
        if (i >= 0) balances[i] = b; else balances.push(b);
        return b;
      }),
      create: jest.fn((b: any) => b),
    };
    const reqRepo = {
      find: jest.fn(async ({ where, order }: any) => {
        let out = requests.filter((r) =>
          r.employeeId === where.employeeId &&
          r.locationId === where.locationId &&
          r.leaveType === where.leaveType &&
          r.status === where.status,
        );
        if (order?.createdAt === 'DESC') out = [...out].sort((a, b) => +b.createdAt - +a.createdAt);
        return out;
      }),
      save: jest.fn(async (r: TimeOffRequest) => {
        const i = requests.findIndex((x) => x.id === r.id);
        if (i >= 0) requests[i] = r; else requests.push(r);
        return r;
      }),
    };
    const logRepo = { save: jest.fn(async (l) => l), create: jest.fn((x) => x) };
    const ds = {
      options: { type: 'postgres' as const },
      transaction: jest.fn(async (fn: any) =>
        fn({ getRepository: (e: any) => (e === TimeOffBalance ? balRepo : reqRepo) }),
      ),
    } as unknown as DataSource;
    return { balances, requests, balRepo, reqRepo, logRepo, ds };
  }

  async function build(secret = 'shh') {
    const f = fixture();
    const mod = await Test.createTestingModule({
      controllers: [BalanceSyncController],
      providers: [
        { provide: getRepositoryToken(TimeOffBalance), useValue: f.balRepo },
        { provide: getRepositoryToken(TimeOffRequest), useValue: f.reqRepo },
        { provide: getRepositoryToken(HcmSyncLog), useValue: f.logRepo },
        { provide: getDataSourceToken(), useValue: f.ds },
        { provide: HCM_WEBHOOK_SECRET, useValue: secret },
      ],
    }).compile();
    return { ctrl: mod.get(BalanceSyncController), ...f };
  }

  it('rejects without secret header', async () => {
    const { ctrl } = await build();
    await expect(ctrl.ingest(undefined, [] as any)).rejects.toMatchObject({ status: 401 });
  });

  it('rejects with wrong secret', async () => {
    const { ctrl } = await build('right');
    await expect(ctrl.ingest('wrong', [{ employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 5 }] as any))
      .rejects.toMatchObject({ status: 401 });
  });

  it('rejects empty body', async () => {
    const { ctrl } = await build();
    await expect(ctrl.ingest('shh', [] as any)).rejects.toMatchObject({ status: 400 });
  });

  it('happy path: balanceDays overwritten, heldDays preserved', async () => {
    const { ctrl, balances } = await build();
    const out = await ctrl.ingest('shh', [{ employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 12 }] as any);
    expect(out.results[0].status).toBe('ok');
    expect(balances[0].balanceDays).toBe(12);
    expect(balances[0].heldDays).toBe(3);
  });

  it('lowered balance below holds → newest PENDING marked CONFLICTED', async () => {
    const { ctrl, requests, balances } = await build();
    // balance becomes 1, held=3 → invariant violated by 2 days; newest pending has 2 days → mark it
    const out = await ctrl.ingest('shh', [{ employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 1 }] as any);
    expect(out.results[0].status).toBe('conflict');
    expect(out.results[0].conflictedRequestIds).toContain('pending-newer');
    const conflicted = requests.find((r) => r.id === 'pending-newer')!;
    expect(conflicted.status).toBe(RequestStatus.CONFLICTED);
    // heldDays refunded for the conflicted req
    expect(balances[0].heldDays).toBe(1);
  });

  it('accepts wrapped { rows: [...] } payload', async () => {
    const { ctrl } = await build();
    const out = await ctrl.ingest('shh', { rows: [{ employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 10 }] } as any);
    expect(out.results).toHaveLength(1);
  });

  it('creates a balance row when none exists', async () => {
    const { ctrl, balances } = await build();
    const out = await ctrl.ingest('shh', [{ employeeId: 99, locationId: 99, leaveType: 'V', balanceDays: 7 }] as any);
    expect(out.results[0].status).toBe('ok');
    expect(balances.find((b) => b.employeeId === 99)?.balanceDays).toBe(7);
  });
});
