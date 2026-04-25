import { ValidationPipe, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { Employee } from '../../src/employees/employee.entity';
import { Location } from '../../src/locations/location.entity';
import { TimeOffBalance } from '../../src/balances/balance.entity';
import { HCM_WEBHOOK_SECRET } from '../../src/balances/balance-sync.controller';
import { HCM_CONFIG } from '../../src/hcm/hcm.client';
import { MAX_ATTEMPTS_TOKEN } from '../../src/requests/hcm-sync.worker';

export interface BootOptions {
  hcmBaseUrl: string;
  webhookSecret?: string;
  /** File path or :memory: */
  database?: string;
  maxAttempts?: number;
  disableScheduling?: boolean;
}

export interface BootedApp {
  app: INestApplication;
  dataSource: DataSource;
  close: () => Promise<void>;
}

export async function bootApp(opts: BootOptions): Promise<BootedApp> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      AppModule.register({
        typeorm: {
          type: 'better-sqlite3',
          database: opts.database ?? ':memory:',
          synchronize: true,
          dropSchema: true,
          entities: [],
        },
        disableScheduling: opts.disableScheduling ?? true,
      }),
    ],
  })
    .overrideProvider(HCM_CONFIG)
    .useValue({ baseUrl: opts.hcmBaseUrl, breakerDisabled: true })
    .overrideProvider(HCM_WEBHOOK_SECRET)
    .useValue(opts.webhookSecret ?? 'test-secret')
    .overrideProvider(MAX_ATTEMPTS_TOKEN)
    .useValue(opts.maxAttempts ?? 5)
    .compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();

  const dataSource = app.get(DataSource);
  return {
    app,
    dataSource,
    close: async () => {
      await app.close();
    },
  };
}

export async function seedDefaults(dataSource: DataSource, balanceDays = 10): Promise<{ employee: Employee; location: Location; balance: TimeOffBalance }> {
  const employee = await dataSource.getRepository(Employee).save({
    externalEmployeeId: 'EMP1',
    name: 'Alice',
    active: true,
  } as Employee);
  const location = await dataSource.getRepository(Location).save({
    externalLocationId: 'LOC1',
    name: 'HQ',
  } as Location);
  const balance = await dataSource.getRepository(TimeOffBalance).save({
    employeeId: employee.id,
    locationId: location.id,
    leaveType: 'VACATION',
    balanceDays,
    heldDays: 0,
    hcmUpdatedAt: new Date(),
  } as TimeOffBalance);
  return { employee, location, balance };
}
