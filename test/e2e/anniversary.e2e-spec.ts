import * as fs from 'fs';
import * as path from 'path';
import { AddressInfo } from 'net';
import request from 'supertest';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { BootedApp, bootApp, seedDefaults } from '../integration/helpers';
import { startMockHcm, MockHcmHandle } from '../mock-hcm/server';

const TMP_DIR = path.resolve(__dirname, '../../tmp');

describe('e2e: anniversary bonus webhook', () => {
  let mock: MockHcmHandle;
  let booted: BootedApp;
  let dbPath: string;

  beforeAll(async () => {
    if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
    dbPath = path.join(TMP_DIR, `anniv-${Date.now()}.sqlite`);
    // First boot the app on a known port so MockHCM can webhook us.
    booted = await bootApp({ hcmBaseUrl: 'http://placeholder', database: dbPath, webhookSecret: 'shh' });
    await booted.app.listen(0);
    const addr = booted.app.getHttpServer().address() as AddressInfo;
    const ourPort = addr.port;

    mock = await startMockHcm({
      seed: [{ externalEmployeeId: 'EMP1', externalLocationId: 'LOC1', leaveType: 'VACATION', balanceDays: 10 }],
      webhookUrl: `http://127.0.0.1:${ourPort}/hcm/balances`,
      webhookSecret: 'shh',
    });
    await seedDefaults(booted.dataSource, 10);
  });

  afterAll(async () => {
    await booted.close();
    await mock.close();
    [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].forEach((p) => fs.existsSync(p) && fs.unlinkSync(p));
  });

  it('anniversary bonus arrives via webhook and lifts the balance', async () => {
    // Send anniversary bonus through MockHCM control plane → it POSTs webhook.
    const ctl = await fetch(`${mock.url}/control/anniversary-bonus`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        externalEmployeeId: 'EMP1', externalLocationId: 'LOC1', leaveType: 'VACATION',
        addDays: 5, employeeId: 1, locationId: 1,
      }),
    });
    const body = await ctl.json();
    expect(body.webhookStatus).toBe(201);

    const bal = await booted.dataSource.getRepository(TimeOffBalance).findOne({ where: { employeeId: 1 } });
    expect(bal?.balanceDays).toBe(15);
  });
});
