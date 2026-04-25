import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TimeOffRequest } from '../requests/request.entity';
import { HcmModule } from '../hcm/hcm.module';
import { BalanceSyncController, HCM_WEBHOOK_SECRET } from './balance-sync.controller';
import { BalanceController } from './balance.controller';
import { TimeOffBalance } from './balance.entity';
import { BalanceService } from './balance.service';

@Module({
  imports: [TypeOrmModule.forFeature([TimeOffBalance, TimeOffRequest]), HcmModule.forRootAsync()],
  providers: [
    BalanceService,
    {
      provide: HCM_WEBHOOK_SECRET,
      useFactory: () => process.env.HCM_WEBHOOK_SECRET ?? 'dev-secret',
    },
  ],
  controllers: [BalanceController, BalanceSyncController],
  exports: [BalanceService, TypeOrmModule],
})
export class BalanceModule {}
