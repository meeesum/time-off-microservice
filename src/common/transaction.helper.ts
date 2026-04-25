import { DataSource, EntityManager, QueryRunner } from 'typeorm';

/**
 * Run `fn` inside a SQLite `BEGIN IMMEDIATE` transaction.
 *
 * TypeORM's default `BEGIN` is `DEFERRED`, which means the write lock isn't
 * acquired until the first write inside the tx — so a SELECT-then-UPDATE can
 * race another writer and fail mid-transaction with SQLITE_BUSY.
 *
 * `BEGIN IMMEDIATE` grabs the RESERVED (write) lock up front. If another
 * writer holds it, busy_timeout kicks in and we wait cleanly instead of
 * failing partway through.
 *
 * For non-SQLite drivers, falls back to the standard transaction wrapper.
 */
export async function runInImmediateTx<T>(
  dataSource: DataSource,
  fn: (em: EntityManager) => Promise<T>,
): Promise<T> {
  const isSqlite =
    dataSource.options.type === 'better-sqlite3' ||
    dataSource.options.type === 'sqlite';

  if (!isSqlite) {
    return dataSource.transaction(fn);
  }

  const queryRunner: QueryRunner = dataSource.createQueryRunner();
  await queryRunner.connect();
  // Issue BEGIN IMMEDIATE manually. We cannot use queryRunner.startTransaction()
  // because it issues a plain BEGIN.
  await queryRunner.query('BEGIN IMMEDIATE');
  // Mark the query runner as in transaction so EntityManager works correctly.
  // The "isTransactionActive" flag is private; we set it via the public API
  // after the BEGIN by stashing state on the runner.
  (queryRunner as unknown as { isTransactionActive: boolean }).isTransactionActive = true;
  try {
    const result = await fn(queryRunner.manager);
    await queryRunner.query('COMMIT');
    (queryRunner as unknown as { isTransactionActive: boolean }).isTransactionActive = false;
    return result;
  } catch (err) {
    try {
      await queryRunner.query('ROLLBACK');
    } catch {
      // ignore rollback errors; original error is more useful
    }
    (queryRunner as unknown as { isTransactionActive: boolean }).isTransactionActive = false;
    throw err;
  } finally {
    await queryRunner.release();
  }
}
