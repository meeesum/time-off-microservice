import * as fs from 'fs';
import * as path from 'path';
import request from 'supertest';
import { Employee } from '../../src/employees/employee.entity';
import { Location } from '../../src/locations/location.entity';
import { BootedApp, bootApp, seedDefaults } from '../integration/helpers';
import { startMockHcm, MockHcmHandle } from '../mock-hcm/server';

const TMP_DIR = path.resolve(__dirname, '../../tmp');

describe('e2e: silent HCM (accepts everything) — defensive local checks must catch bad data', () => {
  let mock: MockHcmHandle;
  let booted: BootedApp;
  let dbPath: string;

  beforeAll(async () => {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    dbPath = path.join(TMP_DIR, `silent-${Date.now()}.sqlite`);
    mock = await startMockHcm({ silent: true });
    booted = await bootApp({ hcmBaseUrl: mock.url, database: dbPath });
    await seedDefaults(booted.dataSource, 10);
  });

  afterAll(async () => {
    await booted.close();
    await mock.close();
    [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].forEach((p) => fs.existsSync(p) && fs.unlinkSync(p));
  });

  it('rejects unknown employee locally even though HCM would accept it', async () => {
    const r = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 9999, locationId: 1, leaveType: 'VACATION',
        startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      });
    expect(r.status).toBe(400);
  });

  it('rejects unknown location locally even though HCM would accept it', async () => {
    const r = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 1, locationId: 9999, leaveType: 'VACATION',
        startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      });
    expect(r.status).toBe(400);
  });

  it('rejects insufficient balance locally even though HCM would accept it', async () => {
    const r = await request(booted.app.getHttpServer())
      .post('/requests')
      .send({
        employeeId: 1, locationId: 1, leaveType: 'VACATION',
        startDate: '2026-05-01', endDate: '2026-05-30', days: 99,
      });
    expect(r.status).toBe(400);
  });
});
