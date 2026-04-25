import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Inject,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { ApiTags } from '@nestjs/swagger';
import { DataSource, Repository } from 'typeorm';
import { runInImmediateTx } from '../common/transaction.helper';
import { HcmDirection, HcmSyncLog } from '../hcm/hcm-sync-log.entity';
import { TimeOffRequest, RequestStatus } from '../requests/request.entity';
import { TimeOffBalance } from './balance.entity';

export const HCM_WEBHOOK_SECRET = 'HCM_WEBHOOK_SECRET';

export interface BalanceUpdateRow {
  employeeId: number;
  locationId: number;
  leaveType: string;
  balanceDays: number;
  updatedAt?: string;
}

export interface BalanceSyncResultRow {
  employeeId: number;
  locationId: number;
  leaveType: string;
  status: 'ok' | 'conflict';
  conflictedRequestIds: string[];
}

@ApiTags('hcm-webhooks')
@Controller('hcm')
export class BalanceSyncController {
  constructor(
    @InjectRepository(TimeOffBalance)
    private readonly balanceRepo: Repository<TimeOffBalance>,
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(HcmSyncLog)
    private readonly logRepo: Repository<HcmSyncLog>,
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(HCM_WEBHOOK_SECRET) private readonly secret: string,
  ) {}

  @Post('balances')
  async ingest(
    @Headers('x-hcm-secret') providedSecret: string | undefined,
    @Body() body: BalanceUpdateRow[] | { rows: BalanceUpdateRow[] },
  ): Promise<{ results: BalanceSyncResultRow[] }> {
    if (!providedSecret || providedSecret !== this.secret) {
      throw new UnauthorizedException('invalid HCM secret');
    }

    const rows: BalanceUpdateRow[] = Array.isArray(body)
      ? body
      : Array.isArray(body?.rows)
        ? body.rows
        : [];
    if (rows.length === 0) {
      throw new BadRequestException('no rows provided');
    }

    // Audit log first (single short tx is fine since it's not the contention path).
    await this.logRepo.save(
      this.logRepo.create({
        direction: HcmDirection.IN,
        requestId: null,
        payload: JSON.stringify(rows),
        responseStatus: 200,
        responseBody: null,
      }),
    );

    const results: BalanceSyncResultRow[] = [];
    for (const row of rows) {
      results.push(await this.applyOne(row));
    }
    return { results };
  }

  private async applyOne(row: BalanceUpdateRow): Promise<BalanceSyncResultRow> {
    return runInImmediateTx(this.dataSource, async (em) => {
      const balanceRepo = em.getRepository(TimeOffBalance);
      const reqRepo = em.getRepository(TimeOffRequest);

      let balance = await balanceRepo.findOne({
        where: {
          employeeId: row.employeeId,
          locationId: row.locationId,
          leaveType: row.leaveType,
        },
      });
      if (!balance) {
        balance = balanceRepo.create({
          employeeId: row.employeeId,
          locationId: row.locationId,
          leaveType: row.leaveType,
          balanceDays: 0,
          heldDays: 0,
        });
      }

      // HCM-wins: overwrite balanceDays. Never touch heldDays.
      balance.balanceDays = row.balanceDays;
      balance.hcmUpdatedAt = row.updatedAt ? new Date(row.updatedAt) : new Date();
      await balanceRepo.save(balance);

      const conflictedIds: string[] = [];
      let available = balance.balanceDays - balance.heldDays;
      if (available < 0) {
        // Walk newest PENDING_HCM_SYNC requests, mark CONFLICTED until invariant holds.
        const pendings = await reqRepo.find({
          where: {
            employeeId: row.employeeId,
            locationId: row.locationId,
            leaveType: row.leaveType,
            status: RequestStatus.PENDING_HCM_SYNC,
          },
          order: { createdAt: 'DESC' },
        });
        for (const r of pendings) {
          if (available >= 0) break;
          r.status = RequestStatus.CONFLICTED;
          r.failureReason = 'HCM_BALANCE_LOWERED';
          await reqRepo.save(r);
          // Refund the held days for the conflicted request.
          balance.heldDays = round2(balance.heldDays - r.days);
          await balanceRepo.save(balance);
          available = balance.balanceDays - balance.heldDays;
          conflictedIds.push(r.id);
        }
      }

      return {
        employeeId: row.employeeId,
        locationId: row.locationId,
        leaveType: row.leaveType,
        status: conflictedIds.length === 0 ? 'ok' : 'conflict',
        conflictedRequestIds: conflictedIds,
      };
    });
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
