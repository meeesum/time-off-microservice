import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TimeOffBalance } from '../balances/balance.entity';
import { Employee } from '../employees/employee.entity';
import { Location } from '../locations/location.entity';
import { HcmModule } from '../hcm/hcm.module';
import { HcmSyncLog } from '../hcm/hcm-sync-log.entity';
import { AdminController } from './admin.controller';
import { HcmSyncWorker, MAX_ATTEMPTS_TOKEN } from './hcm-sync.worker';
import { TimeOffRequestController } from './request.controller';
import { TimeOffRequest } from './request.entity';
import { TimeOffRequestService } from './request.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      TimeOffRequest,
      TimeOffBalance,
      Employee,
      Location,
      HcmSyncLog,
    ]),
    HcmModule.forRootAsync(),
  ],
  controllers: [TimeOffRequestController, AdminController],
  providers: [
    TimeOffRequestService,
    HcmSyncWorker,
    {
      provide: MAX_ATTEMPTS_TOKEN,
      useFactory: () =>
        process.env.HCM_MAX_ATTEMPTS
          ? Number(process.env.HCM_MAX_ATTEMPTS)
          : 10,
    },
  ],
  exports: [TimeOffRequestService, HcmSyncWorker],
})
export class TimeOffRequestModule {}
