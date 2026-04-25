import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { runInImmediateTx } from '../common/transaction.helper';
import { TimeOffBalance } from './balance.entity';

export interface BalanceView {
  employeeId: number;
  locationId: number;
  leaveType: string;
  balanceDays: number;
  heldDays: number;
  availableDays: number;
  hcmUpdatedAt?: Date | null;
}

@Injectable()
export class BalanceService {
  constructor(
    @InjectRepository(TimeOffBalance)
    private readonly balanceRepo: Repository<TimeOffBalance>,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async listForEmployee(employeeId: number): Promise<BalanceView[]> {
    const rows = await this.balanceRepo.find({ where: { employeeId } });
    return rows.map((r) => this.toView(r));
  }

  async getOne(
    employeeId: number,
    locationId: number,
    leaveType: string,
  ): Promise<BalanceView> {
    const row = await this.balanceRepo.findOne({
      where: { employeeId, locationId, leaveType },
    });
    if (!row) {
      throw new NotFoundException('balance not found');
    }
    return this.toView(row);
  }

  async upsertSeed(input: {
    employeeId: number;
    locationId: number;
    leaveType: string;
    balanceDays: number;
  }): Promise<TimeOffBalance> {
    return runInImmediateTx(this.dataSource, async (em) => {
      const repo = em.getRepository(TimeOffBalance);
      const existing = await repo.findOne({
        where: {
          employeeId: input.employeeId,
          locationId: input.locationId,
          leaveType: input.leaveType,
        },
      });
      if (existing) {
        existing.balanceDays = input.balanceDays;
        existing.hcmUpdatedAt = new Date();
        return repo.save(existing);
      }
      return repo.save(
        repo.create({
          employeeId: input.employeeId,
          locationId: input.locationId,
          leaveType: input.leaveType,
          balanceDays: input.balanceDays,
          heldDays: 0,
          hcmUpdatedAt: new Date(),
        }),
      );
    });
  }

  private toView(b: TimeOffBalance): BalanceView {
    return {
      employeeId: b.employeeId,
      locationId: b.locationId,
      leaveType: b.leaveType,
      balanceDays: b.balanceDays,
      heldDays: b.heldDays,
      availableDays: round2(b.balanceDays - b.heldDays),
      hcmUpdatedAt: b.hcmUpdatedAt,
    };
  }

}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
