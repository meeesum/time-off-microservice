import * as fs from 'fs';
import * as path from 'path';
import nock from 'nock';
import request from 'supertest';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { applySqlitePragmas } from '../../src/common/pragmas';
import { BootedApp, bootApp, seedDefaults } from '../integration/helpers';

const HCM_BASE = 'http://hcm-stub.test';
const TMP_DIR = path.resolve(__dirname, '../../tmp');
const DB_PATH = path.join(TMP_DIR, `webhook-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sqlite`);

describe('concurrency: webhook + requests in parallel', () => {
  let booted: BootedApp;

  beforeAll(async () => {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    nock.disableNetConnect();
    nock.enableNetConnect((host) => host.startsWith('127.0.0.1') || host.startsWith('localhost'));
    booted = await bootApp({ hcmBaseUrl: HCM_BASE, database: DB_PATH, webhookSecret: 'shh' });
    await applySqlitePragmas(booted.dataSource);
    await booted.app.listen(0);
    await seedDefaults(booted.dataSource, 20);
  });

  afterAll(async () => {
    await booted.close();
    nock.cleanAll();
    nock.enableNetConnect();
    if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);
    const wal = `${DB_PATH}-wal`;
    const shm = `${DB_PATH}-shm`;
    if (fs.existsSync(wal)) fs.unlinkSync(wal);
    if (fs.existsSync(shm)) fs.unlinkSync(shm);
  });

  it('balanceDays / heldDays remain consistent under simultaneous writes', async () => {
    nock(HCM_BASE).persist().post('/hcm/time-off').reply(200, () => ({
      status: 'APPROVED',
      hcmReference: `HCM-${Math.random().toString(36).slice(2, 8)}`,
    }));

    const server = booted.app.getHttpServer();

    const submits = Array.from({ length: 10 }).map(() =>
      request(server).post('/requests').send({
        employeeId: 1, locationId: 1, leaveType: 'VACATION',
        startDate: '2026-05-01', endDate: '2026-05-01', days: 1,
      }).ok(() => true).then((r) => r.status),
    );

    const webhooks = Array.from({ length: 5 }).map((_, i) =>
      request(server)
        .post('/hcm/balances')
        .set('x-hcm-secret', 'shh')
        .send([{ employeeId: 1, locationId: 1, leaveType: 'VACATION', balanceDays: 20 - i }])
        .ok(() => true).then((r) => r.status),
    );

    const all = await Promise.all([...submits, ...webhooks]);
    expect(all.every((s) => s !== 500)).toBe(true);

    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    // The webhook overwrites balanceDays to one of {16..20}; heldDays should be ≥0 and integer-ish.
    expect(bal!.heldDays).toBeGreaterThanOrEqual(0);
    expect(bal!.balanceDays).toBeGreaterThanOrEqual(0);
  }, 60000);
});
