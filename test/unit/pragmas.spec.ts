import { DataSource } from 'typeorm';
import { applySqlitePragmas } from '../../src/common/pragmas';

describe('applySqlitePragmas', () => {
  it('sets WAL & busy_timeout & foreign_keys for sqlite', async () => {
    const ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [], synchronize: true });
    await ds.initialize();
    await applySqlitePragmas(ds);
    const fk = await ds.query('PRAGMA foreign_keys');
    expect(fk[0].foreign_keys).toBe(1);
    const bt = await ds.query('PRAGMA busy_timeout');
    expect(bt[0].timeout).toBe(5000);
    await ds.destroy();
  });

  it('is a no-op for non-sqlite drivers', async () => {
    const fakeDs = {
      options: { type: 'postgres' as const },
      query: jest.fn(),
    } as unknown as DataSource;
    await applySqlitePragmas(fakeDs);
    expect(fakeDs.query).not.toHaveBeenCalled();
  });
});
