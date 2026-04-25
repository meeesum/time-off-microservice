import { DynamicModule, Module, OnApplicationBootstrap } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule, TypeOrmModuleOptions } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { TimeOffBalance } from './balances/balance.entity';
import { BalanceModule } from './balances/balance.module';
import { applySqlitePragmas } from './common/pragmas';
import { Employee } from './employees/employee.entity';
import { EmployeesModule } from './employees/employees.module';
import { HcmSyncLog } from './hcm/hcm-sync-log.entity';
import { HealthController } from './health.controller';
import { Location } from './locations/location.entity';
import { LocationsModule } from './locations/locations.module';
import { TimeOffRequest } from './requests/request.entity';
import { TimeOffRequestModule } from './requests/request.module';

export interface AppModuleOptions {
  /** Override TypeORM options. If omitted, env-driven default is used. */
  typeorm?: TypeOrmModuleOptions;
  /** Disable @nestjs/schedule (cron) — useful for tests. */
  disableScheduling?: boolean;
}

const ALL_ENTITIES = [
  TimeOffBalance,
  Employee,
  Location,
  TimeOffRequest,
  HcmSyncLog,
];

@Module({})
export class AppModule implements OnApplicationBootstrap {
  constructor(private readonly dataSource: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
    await applySqlitePragmas(this.dataSource);
  }

  static register(options: AppModuleOptions = {}): DynamicModule {
    const typeorm: TypeOrmModuleOptions =
      options.typeorm ?? {
        type: 'better-sqlite3',
        database: process.env.DB_PATH ?? './data/time-off.sqlite',
        entities: ALL_ENTITIES,
        synchronize: true,
      };

    const imports: DynamicModule['imports'] = [
      TypeOrmModule.forRoot({
        ...typeorm,
        entities: ALL_ENTITIES,
        autoLoadEntities: true,
      }),
      EmployeesModule,
      LocationsModule,
      BalanceModule,
      TimeOffRequestModule,
    ];

    if (!options.disableScheduling) {
      imports.unshift(ScheduleModule.forRoot());
    }

    return {
      module: AppModule,
      imports,
      controllers: [HealthController],
    };
  }
}
