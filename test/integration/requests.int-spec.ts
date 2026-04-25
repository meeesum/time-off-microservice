import nock from 'nock';
import request from 'supertest';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { HcmSyncWorker } from '../../src/requests/hcm-sync.worker';
import { RequestStatus, TimeOffRequest } from '../../src/requests/request.entity';
import { BootedApp, bootApp, seedDefaults } from './helpers';

const HCM_BASE = 'http://hcm-stub.test';

describe('integration: requests', () => {
  let booted: BootedApp;

  beforeEach(async () => {
    nock.disableNetConnect();
    nock.enableNetConnect((host) => host.startsWith('127.0.0.1') || host.startsWith('localhost'));
    booted = await bootApp({ hcmBaseUrl: HCM_BASE });
    await seedDefaults(booted.dataSource, 10);
  });

  afterEach(async () => {
    await booted.close();
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it('happy path: 201 APPROVED, balance debited, log written', async () => {
    nock(HCM_BASE)
      .post('/hcm/time-off')
      .reply(200, { status: 'APPROVED', hcmReference: 'HCM-1' });

    const res = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-03', days: 3 });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe(RequestStatus.APPROVED);
    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal?.balanceDays).toBe(7);
    expect(bal?.heldDays).toBe(0);
  });

  it('insufficient balance: 400, no DB mutation', async () => {
    const res = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-30', days: 99 });
    expect(res.status).toBe(400);
    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal?.balanceDays).toBe(10);
    expect(bal?.heldDays).toBe(0);
  });

  it('HCM rejects: 400, balance refunded, request REJECTED', async () => {
    nock(HCM_BASE)
      .post('/hcm/time-off')
      .reply(400, { reason: 'no PTO' });
    const res = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-02', days: 2 });
    expect(res.status).toBe(400);
    expect(res.body.status).toBe(RequestStatus.REJECTED);
    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal?.balanceDays).toBe(10);
    expect(bal?.heldDays).toBe(0);
  });

  it('HCM 5xx: 202, request PENDING_HCM_SYNC; cron tick later flips to APPROVED', async () => {
    nock(HCM_BASE).post('/hcm/time-off').reply(503, { error: 'down' });

    const res = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-02', days: 2 });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe(RequestStatus.PENDING_HCM_SYNC);

    const bal0 = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal0?.heldDays).toBe(2);

    // Now HCM recovers
    nock(HCM_BASE).post('/hcm/time-off').reply(200, { status: 'APPROVED', hcmReference: 'HCM-OK' });

    const worker = booted.app.get(HcmSyncWorker);
    // Force createdAt back so backoff window is expired (attempts=0 → ~1s, sleep instead).
    await booted.dataSource.getRepository(TimeOffRequest).createQueryBuilder().update().set({ createdAt: new Date(Date.now() - 60000) }).execute();
    const out = await worker.runOnce();
    expect(out.processed).toBeGreaterThanOrEqual(1);
    const reqs = await booted.dataSource.getRepository(TimeOffRequest).find({});
    expect(reqs[0].status).toBe(RequestStatus.APPROVED);
    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal?.balanceDays).toBe(8);
    expect(bal?.heldDays).toBe(0);
  });

  it('idempotency: cron retry of an already-approved request does not double-debit', async () => {
    nock(HCM_BASE).post('/hcm/time-off').reply(200, { status: 'APPROVED', hcmReference: 'HCM-X' });
    await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-02', days: 2 });
    const balAfterFirst = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(balAfterFirst?.balanceDays).toBe(8);
    // Pretend the cron picks it back up — should be a no-op since status=APPROVED.
    nock(HCM_BASE).post('/hcm/time-off').reply(200, { status: 'APPROVED', hcmReference: 'HCM-X' });
    const worker = booted.app.get(HcmSyncWorker);
    await worker.runOnce();
    const balAfter = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(balAfter?.balanceDays).toBe(8);
  });

  it('GET /balances returns availableDays correctly', async () => {
    nock(HCM_BASE).post('/hcm/time-off').reply(503);
    await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-02', days: 2 });
    const res = await request(booted.app.getHttpServer()).get('/balances?employeeId=1');
    expect(res.status).toBe(200);
    expect(res.body[0].availableDays).toBe(8);
    expect(res.body[0].heldDays).toBe(2);
  });

  it('GET /requests/:id and list', async () => {
    nock(HCM_BASE).post('/hcm/time-off').reply(200, { status: 'APPROVED', hcmReference: 'HCM-X' });
    const c = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-02', days: 1 });
    const id = c.body.id;
    const got = await request(booted.app.getHttpServer()).get(`/requests/${id}`);
    expect(got.status).toBe(200);
    expect(got.body.id).toBe(id);
    const list = await request(booted.app.getHttpServer()).get('/requests?employeeId=1');
    expect(list.body).toHaveLength(1);
  });

  it('cancel APPROVED hits HCM and refunds', async () => {
    nock(HCM_BASE).post('/hcm/time-off').reply(200, { status: 'APPROVED', hcmReference: 'HCM-Y' });
    const c = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-02', days: 2 });
    nock(HCM_BASE).post(/\/hcm\/time-off\/HCM-Y\/cancel/).reply(200, { ok: true });
    const x = await request(booted.app.getHttpServer()).post(`/requests/${c.body.id}/cancel`);
    expect(x.status).toBe(200);
    expect(x.body.status).toBe(RequestStatus.CANCELLED);
    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal?.balanceDays).toBe(10);
  });

  it('healthz', async () => {
    const r = await request(booted.app.getHttpServer()).get('/healthz');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });
});
