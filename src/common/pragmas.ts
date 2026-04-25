import { DataSource } from 'typeorm';

/**
 * Apply SQLite PRAGMAs required for safe concurrent operation.
 * Must be invoked after the DataSource is initialized.
 *
 * - journal_mode=WAL: writers don't block readers
 * - busy_timeout=5000: wait up to 5s for the write lock instead of failing immediately
 * - synchronous=NORMAL: durable enough with WAL, faster than FULL
 * - foreign_keys=ON: SQLite disables FKs by default (!)
 *
 * No-op for non-SQLite drivers (e.g. tests using a different DB).
 */
export async function applySqlitePragmas(dataSource: DataSource): Promise<void> {
  if (
    dataSource.options.type !== 'better-sqlite3' &&
    dataSource.options.type !== 'sqlite'
  ) {
    return;
  }

  // Order matters: journal_mode first, then the rest.
  await dataSource.query('PRAGMA journal_mode=WAL');
  await dataSource.query('PRAGMA busy_timeout=5000');
  await dataSource.query('PRAGMA synchronous=NORMAL');
  await dataSource.query('PRAGMA foreign_keys=ON');
}
