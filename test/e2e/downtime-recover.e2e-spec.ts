import * as fs from 'fs';
import * as path from 'path';
import request from 'supertest';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { HcmSyncWorker } from '../../src/requests/hcm-sync.worker';
import { RequestStatus, TimeOffRequest } from '../../src/requests/request.entity';
import { BootedApp, bootApp, seedDefaults } from '../integration/helpers';
import { startMockHcm, MockHcmHandle } from '../mock-hcm/server';

const TMP_DIR = path.resolve(__dirname, '../../tmp');

describe('e2e: HCM downtime then recover', () => {
  let mock: MockHcmHandle;
  let booted: BootedApp;
  let dbPath: string;

  beforeAll(async () => {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    dbPath = path.join(TMP_DIR, `downtime-${Date.now()}.sqlite`);
    mock = await startMockHcm({
      seed: [{ externalEmployeeId: 'EMP1', externalLocationId: 'LOC1', leaveType: 'VACATION', balanceDays: 10 }],
    });
    booted = await bootApp({ hcmBaseUrl: mock.url, database: dbPath, maxAttempts: 5 });
    await seedDefaults(booted.dataSource, 10);
  });

  afterAll(async () => {
    await booted.close();
    await mock.close();
    [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].forEach((p) => fs.existsSync(p) && fs.unlinkSync(p));
  });

  it('HCM down → 202, then cron eventually flips to APPROVED after MockHcm heals', async () => {
    mock.failNext(1);

    const submit = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-02', days: 2 });
    expect(submit.status).toBe(202);
    expect(submit.body.status).toBe(RequestStatus.PENDING_HCM_SYNC);

    // Backdate createdAt + lastAttemptAt so backoff window is satisfied.
    await booted.dataSource.getRepository(TimeOffRequest).createQueryBuilder().update()
      .set({ createdAt: new Date(Date.now() - 600_000), lastAttemptAt: new Date(Date.now() - 600_000) })
      .execute();

    const worker = booted.app.get(HcmSyncWorker);
    // Drive worker until settled (or up to 5 ticks).
    for (let i = 0; i < 5; i++) {
      await worker.runOnce();
      const reqs = await booted.dataSource.getRepository(TimeOffRequest).find({});
      if (reqs[0].status !== RequestStatus.PENDING_HCM_SYNC) break;
      await booted.dataSource.getRepository(TimeOffRequest).createQueryBuilder().update()
        .set({ lastAttemptAt: new Date(Date.now() - 600_000) })
        .execute();
    }

    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    const reqs = await booted.dataSource.getRepository(TimeOffRequest).find({});
    expect(reqs[0].status).toBe(RequestStatus.APPROVED);
    expect(bal?.balanceDays).toBe(8);
    expect(bal?.heldDays).toBe(0);
  });
});
