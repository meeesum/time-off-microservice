import * as fs from 'fs';
import * as path from 'path';
import nock from 'nock';
import request from 'supertest';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { RequestStatus, TimeOffRequest } from '../../src/requests/request.entity';
import { applySqlitePragmas } from '../../src/common/pragmas';
import { BootedApp, bootApp, seedDefaults } from '../integration/helpers';

const HCM_BASE = 'http://hcm-stub.test';
const TMP_DIR = path.resolve(__dirname, '../../tmp');
const DB_PATH = path.join(TMP_DIR, `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sqlite`);

describe('concurrency: 50× parallel requests for an employee with 5 days', () => {
  let booted: BootedApp;

  beforeAll(async () => {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    nock.disableNetConnect();
    nock.enableNetConnect((host) => host.startsWith('127.0.0.1') || host.startsWith('localhost'));
    booted = await bootApp({ hcmBaseUrl: HCM_BASE, database: DB_PATH });
    await applySqlitePragmas(booted.dataSource);
    await booted.app.listen(0);
    await seedDefaults(booted.dataSource, 5);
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

  it('exactly 5 approvals, ~45 rejections, no over-booking', async () => {
    // HCM approves whatever it sees. Local pre-check is the gate.
    nock(HCM_BASE).persist().post('/hcm/time-off').reply(200, (uri, body) => ({
      status: 'APPROVED',
      hcmReference: `HCM-${Math.random().toString(36).slice(2, 8)}`,
    }));

    const N = 50;
    const server = booted.app.getHttpServer();
    const promises = Array.from({ length: N }).map((_, i) =>
      request(server)
        .post('/requests')
        .send({
          employeeId: 1, locationId: 1, leaveType: 'VACATION',
          startDate: '2026-05-01', endDate: '2026-05-01', days: 1,
        })
        .ok(() => true) // accept all status codes for inspection
        .then((res) => ({ status: res.status, body: res.body })),
    );
    const results = await Promise.all(promises);

    const approvals = results.filter((r) => r.status === 201).length;
    const rejections = results.filter((r) => r.status === 400).length;
    const pending = results.filter((r) => r.status === 202).length;
    expect(approvals).toBe(5);
    expect(approvals + rejections + pending).toBe(N);

    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal!.balanceDays).toBe(0);
    expect(bal!.heldDays).toBe(0);

    const reqs = await booted.dataSource.getRepository(TimeOffRequest).find({});
    const approvedRows = reqs.filter((r) => r.status === RequestStatus.APPROVED).length;
    expect(approvedRows).toBe(5);
  }, 60000);
});
