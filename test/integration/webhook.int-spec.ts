import nock from 'nock';
import request from 'supertest';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { RequestStatus, TimeOffRequest } from '../../src/requests/request.entity';
import { BootedApp, bootApp, seedDefaults } from './helpers';

const HCM_BASE = 'http://hcm-stub.test';

describe('integration: webhook /hcm/balances', () => {
  let booted: BootedApp;

  beforeEach(async () => {
    nock.disableNetConnect();
    nock.enableNetConnect((host) => host.startsWith('127.0.0.1') || host.startsWith('localhost'));
    booted = await bootApp({ hcmBaseUrl: HCM_BASE, webhookSecret: 'shh' });
    await seedDefaults(booted.dataSource, 10);
  });

  afterEach(async () => {
    await booted.close();
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it('overrides balance, returns ok per row', async () => {
    const r = await request(booted.app.getHttpServer())
      .post('/hcm/balances')
      .set('x-hcm-secret', 'shh')
      .send([{ employeeId: 1, locationId: 1, leaveType: 'VACATION', balanceDays: 7.5 }]);
    expect(r.status).toBe(201);
    expect(r.body.results[0].status).toBe('ok');
    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal?.balanceDays).toBe(7.5);
    expect(bal?.heldDays).toBe(0);
  });

  it('lowering balance below holds → CONFLICTED + admin endpoint surfaces it', async () => {
    nock(HCM_BASE).post('/hcm/time-off').reply(503);
    await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-05-01', endDate: '2026-05-04', days: 4 });
    nock(HCM_BASE).post('/hcm/time-off').reply(503);
    await request(booted.app.getHttpServer())
      .post('/requests')
      .send({ employeeId: 1, locationId: 1, leaveType: 'VACATION', startDate: '2026-06-01', endDate: '2026-06-03', days: 3 });

    const balBefore = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(balBefore?.heldDays).toBe(7);

    const r = await request(booted.app.getHttpServer())
      .post('/hcm/balances')
      .set('x-hcm-secret', 'shh')
      .send([{ employeeId: 1, locationId: 1, leaveType: 'VACATION', balanceDays: 2 }]);
    expect(r.status).toBe(201);
    expect(r.body.results[0].status).toBe('conflict');
    expect(r.body.results[0].conflictedRequestIds.length).toBeGreaterThan(0);

    const conflicts = await request(booted.app.getHttpServer()).get('/admin/conflicts');
    expect(conflicts.status).toBe(200);
    expect(conflicts.body.length).toBeGreaterThan(0);
    expect(conflicts.body[0].status).toBe(RequestStatus.CONFLICTED);
  });

  it('rejects without secret', async () => {
    const r = await request(booted.app.getHttpServer())
      .post('/hcm/balances')
      .send([{ employeeId: 1, locationId: 1, leaveType: 'VACATION', balanceDays: 7 }]);
    expect(r.status).toBe(401);
  });
});
