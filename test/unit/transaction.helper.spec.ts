import { DataSource } from 'typeorm';
import { runInImmediateTx } from '../../src/common/transaction.helper';
import { TimeOffBalance } from '../../src/balances/balance.entity';

describe('runInImmediateTx', () => {
  let ds: DataSource;

  beforeAll(async () => {
    ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [TimeOffBalance],
      synchronize: true,
    });
    await ds.initialize();
  });

  afterAll(async () => {
    await ds.destroy();
  });

  it('commits on success', async () => {
    const result = await runInImmediateTx(ds, async (em) => {
      const repo = em.getRepository(TimeOffBalance);
      const row = repo.create({ employeeId: 1, locationId: 1, leaveType: 'V', balanceDays: 10, heldDays: 0 });
      await repo.save(row);
      return row.id;
    });
    expect(result).toBeDefined();
    const found = await ds.getRepository(TimeOffBalance).findOne({ where: { id: result } });
    expect(found?.balanceDays).toBe(10);
  });

  it('rolls back on throw', async () => {
    const before = await ds.getRepository(TimeOffBalance).count();
    await expect(
      runInImmediateTx(ds, async (em) => {
        const repo = em.getRepository(TimeOffBalance);
        await repo.save(repo.create({ employeeId: 99, locationId: 99, leaveType: 'X', balanceDays: 1, heldDays: 0 }));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const after = await ds.getRepository(TimeOffBalance).count();
    expect(after).toBe(before);
  });

  it('uses standard transaction for non-sqlite', async () => {
    // simulate non-sqlite via an in-memory mock
    const fakeDs = {
      options: { type: 'postgres' as const },
      transaction: jest.fn().mockResolvedValue('done'),
    } as unknown as DataSource;
    const out = await runInImmediateTx(fakeDs, async () => 'done');
    expect(out).toBe('done');
    expect(fakeDs.transaction).toHaveBeenCalled();
  });
});
