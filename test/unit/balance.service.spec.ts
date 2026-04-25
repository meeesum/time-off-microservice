import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { BalanceService } from '../../src/balances/balance.service';

describe('BalanceService', () => {
  function repoStub(initial: TimeOffBalance[] = []) {
    const data = [...initial];
    return {
      find: jest.fn(async ({ where }: any) => data.filter((d) => d.employeeId === where.employeeId)),
      findOne: jest.fn(async ({ where }: any) =>
        data.find(
          (d) =>
            d.employeeId === where.employeeId &&
            d.locationId === where.locationId &&
            d.leaveType === where.leaveType,
        ) ?? null,
      ),
      save: jest.fn(async (entity: TimeOffBalance) => {
        const i = data.findIndex(
          (d) =>
            d.employeeId === entity.employeeId &&
            d.locationId === entity.locationId &&
            d.leaveType === entity.leaveType,
        );
        if (i >= 0) data[i] = entity;
        else data.push(entity);
        return entity;
      }),
      create: jest.fn((entity: any) => entity),
    };
  }

  async function build(initial: TimeOffBalance[] = []) {
    const repo = repoStub(initial);
    const ds = {
      options: { type: 'postgres' as const },
      transaction: jest.fn(async (fn: any) =>
        fn({ getRepository: () => repo }),
      ),
    } as unknown as DataSource;
    const mod = await Test.createTestingModule({
      providers: [
        BalanceService,
        { provide: getRepositoryToken(TimeOffBalance), useValue: repo },
        { provide: getDataSourceToken(), useValue: ds },
      ],
    }).compile();
    return { svc: mod.get(BalanceService), repo };
  }

  it('listForEmployee returns availableDays = balance - held', async () => {
    const { svc } = await build([
      { id: 1, employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 10, heldDays: 3, hcmUpdatedAt: null, version: 1 },
    ]);
    const out = await svc.listForEmployee(1);
    expect(out[0].availableDays).toBe(7);
  });

  it('getOne throws when missing', async () => {
    const { svc } = await build();
    await expect(svc.getOne(1, 1, 'V')).rejects.toMatchObject({ status: 404 });
  });

  it('upsertSeed creates and updates', async () => {
    const { svc } = await build();
    const a = await svc.upsertSeed({ employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 5 });
    expect(a.balanceDays).toBe(5);
    const b = await svc.upsertSeed({ employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 8 });
    expect(b.balanceDays).toBe(8);
  });
});
