import { HttpModule } from '@nestjs/axios';
import { DynamicModule, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HCM_CONFIG, HcmClient, HcmConfig } from './hcm.client';
import { HcmSyncLog } from './hcm-sync-log.entity';

@Module({})
export class HcmModule {
  static forRoot(config: HcmConfig): DynamicModule {
    return {
      module: HcmModule,
      imports: [HttpModule, TypeOrmModule.forFeature([HcmSyncLog])],
      providers: [
        { provide: HCM_CONFIG, useValue: config },
        HcmClient,
      ],
      exports: [HcmClient, TypeOrmModule],
    };
  }

  static forRootAsync(): DynamicModule {
    return {
      module: HcmModule,
      imports: [HttpModule, TypeOrmModule.forFeature([HcmSyncLog])],
      providers: [
        {
          provide: HCM_CONFIG,
          useFactory: (): HcmConfig => ({
            baseUrl: process.env.HCM_BASE_URL ?? 'http://localhost:4001',
            timeoutMs: process.env.HCM_TIMEOUT_MS
              ? Number(process.env.HCM_TIMEOUT_MS)
              : undefined,
          }),
        },
        HcmClient,
      ],
      exports: [HcmClient, TypeOrmModule],
    };
  }
}
