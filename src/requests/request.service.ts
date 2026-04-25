import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { v4 as uuid } from 'uuid';
import { TimeOffBalance } from '../balances/balance.entity';
import { runInImmediateTx } from '../common/transaction.helper';
import { Employee } from '../employees/employee.entity';
import { HcmDirection, HcmSyncLog } from '../hcm/hcm-sync-log.entity';
import { HcmClient } from '../hcm/hcm.client';
import { Location } from '../locations/location.entity';
import { CreateRequestDto } from './request.dto';
import { RequestStatus, TimeOffRequest } from './request.entity';

export interface CreateRequestResult {
  request: TimeOffRequest;
  /** HTTP code the controller should return: 201 APPROVED, 202 PENDING, 400 REJECTED. */
  statusCode: 201 | 202 | 400;
}

@Injectable()
export class TimeOffRequestService {
  private readonly logger = new Logger(TimeOffRequestService.name);

  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    @InjectRepository(TimeOffBalance)
    private readonly balanceRepo: Repository<TimeOffBalance>,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(Location)
    private readonly locationRepo: Repository<Location>,
    @InjectRepository(HcmSyncLog)
    private readonly logRepo: Repository<HcmSyncLog>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly hcm: HcmClient,
  ) {}

  async createRequest(dto: CreateRequestDto): Promise<CreateRequestResult> {
    // ---- Defensive pre-checks (proves the "silent HCM" path) ----
    const [employee, location] = await Promise.all([
      this.employeeRepo.findOne({ where: { id: dto.employeeId, active: true } }),
      this.locationRepo.findOne({ where: { id: dto.locationId } }),
    ]);
    if (!employee) {
      throw new BadRequestException('unknown or inactive employee');
    }
    if (!location) {
      throw new BadRequestException('unknown location');
    }

    // ---- Tx 1: reserve heldDays + insert PENDING request ----
    const requestId = uuid();
    const reserved = await runInImmediateTx(this.dataSource, async (em) => {
      const balance = await em.getRepository(TimeOffBalance).findOne({
        where: {
          employeeId: dto.employeeId,
          locationId: dto.locationId,
          leaveType: dto.leaveType,
        },
      });
      if (!balance) {
        throw new BadRequestException('no balance for that leave type');
      }
      const available = balance.balanceDays - balance.heldDays;
      if (available < dto.days) {
        throw new BadRequestException(
          `insufficient balance (available=${available}, requested=${dto.days})`,
        );
      }
      balance.heldDays = round2(balance.heldDays + dto.days);
      await em.getRepository(TimeOffBalance).save(balance);

      const req = em.getRepository(TimeOffRequest).create({
        id: requestId,
        employeeId: dto.employeeId,
        locationId: dto.locationId,
        leaveType: dto.leaveType,
        startDate: dto.startDate,
        endDate: dto.endDate,
        days: dto.days,
        status: RequestStatus.PENDING_HCM_SYNC,
        attempts: 0,
      });
      return em.getRepository(TimeOffRequest).save(req);
    });

    // ---- HTTP — outside any DB transaction ----
    const outcome = await this.callHcm(reserved, employee.externalEmployeeId, location.externalLocationId);

    // ---- Tx 2: settle ----
    const settled = await this.applyOutcome(reserved.id, outcome);

    return {
      request: settled,
      statusCode:
        settled.status === RequestStatus.APPROVED
          ? 201
          : settled.status === RequestStatus.REJECTED
            ? 400
            : 202,
    };
  }

  private async callHcm(
    req: TimeOffRequest,
    externalEmployeeId: string,
    externalLocationId: string,
  ): Promise<
    | { kind: 'APPROVED'; hcmReference: string }
    | { kind: 'REJECTED'; reason: string }
    | { kind: 'UNAVAILABLE'; reason: string }
  > {
    const payload = {
      requestId: req.id,
      externalEmployeeId,
      externalLocationId,
      leaveType: req.leaveType,
      startDate: req.startDate,
      endDate: req.endDate,
      days: req.days,
    };

    if (this.hcm.isCircuitOpen()) {
      await this.logHcm(req.id, payload, null, 'CIRCUIT_OPEN');
      return { kind: 'UNAVAILABLE', reason: 'circuit open' };
    }

    const result = await this.hcm.submit(payload);
    await this.logHcm(
      req.id,
      payload,
      result.kind === 'APPROVED' ? 200 : result.kind === 'REJECTED' ? 400 : 503,
      JSON.stringify(result),
    );
    return result;
  }

  /**
   * Apply an HCM outcome inside a short Tx2.
   * Used by both the live submission path and the cron retry worker.
   */
  async applyOutcome(
    requestId: string,
    outcome:
      | { kind: 'APPROVED'; hcmReference: string }
      | { kind: 'REJECTED'; reason: string }
      | { kind: 'UNAVAILABLE'; reason: string },
    opts: { incrementAttempt?: boolean; finalRejectReason?: string } = {},
  ): Promise<TimeOffRequest> {
    return runInImmediateTx(this.dataSource, async (em) => {
      const reqRepo = em.getRepository(TimeOffRequest);
      const balRepo = em.getRepository(TimeOffBalance);
      const req = await reqRepo.findOne({ where: { id: requestId } });
      if (!req) {
        throw new NotFoundException('request not found');
      }
      // Idempotency guard: if not pending anymore, do nothing.
      if (req.status !== RequestStatus.PENDING_HCM_SYNC) {
        return req;
      }
      const balance = await balRepo.findOne({
        where: {
          employeeId: req.employeeId,
          locationId: req.locationId,
          leaveType: req.leaveType,
        },
      });
      if (!balance) {
        throw new NotFoundException('balance vanished');
      }

      if (opts.incrementAttempt) {
        req.attempts += 1;
        req.lastAttemptAt = new Date();
      }

      if (outcome.kind === 'APPROVED') {
        balance.heldDays = round2(balance.heldDays - req.days);
        balance.balanceDays = round2(balance.balanceDays - req.days);
        req.status = RequestStatus.APPROVED;
        req.hcmReference = outcome.hcmReference;
        req.failureReason = null;
        await balRepo.save(balance);
        return reqRepo.save(req);
      }

      if (outcome.kind === 'REJECTED') {
        balance.heldDays = round2(balance.heldDays - req.days);
        req.status = RequestStatus.REJECTED;
        req.failureReason = outcome.reason;
        await balRepo.save(balance);
        return reqRepo.save(req);
      }

      // UNAVAILABLE — leave PENDING for cron, optional final-reject.
      if (opts.finalRejectReason) {
        balance.heldDays = round2(balance.heldDays - req.days);
        req.status = RequestStatus.REJECTED;
        req.failureReason = opts.finalRejectReason;
        await balRepo.save(balance);
        return reqRepo.save(req);
      }
      // Just save attempt counter bump.
      return reqRepo.save(req);
    });
  }

  async findById(id: string): Promise<TimeOffRequest> {
    const req = await this.requestRepo.findOne({ where: { id } });
    if (!req) {
      throw new NotFoundException('request not found');
    }
    return req;
  }

  async list(filter: { employeeId?: number; status?: string }): Promise<TimeOffRequest[]> {
    const where: Record<string, unknown> = {};
    if (filter.employeeId !== undefined) where.employeeId = filter.employeeId;
    if (filter.status) where.status = filter.status;
    return this.requestRepo.find({ where, order: { createdAt: 'DESC' } });
  }

  async cancel(id: string): Promise<TimeOffRequest> {
    const req = await this.requestRepo.findOne({ where: { id } });
    if (!req) throw new NotFoundException('request not found');
    if (
      req.status !== RequestStatus.APPROVED &&
      req.status !== RequestStatus.PENDING_HCM_SYNC
    ) {
      throw new BadRequestException(`cannot cancel request in ${req.status}`);
    }

    if (req.status === RequestStatus.APPROVED && req.hcmReference) {
      const result = await this.hcm.cancel({
        requestId: req.id,
        hcmReference: req.hcmReference,
      });
      await this.logHcm(req.id, { cancel: req.hcmReference }, result.kind === 'CANCELLED' ? 200 : 503, JSON.stringify(result));
      // If HCM unreachable for cancel, return original; admin can retry.
      if (result.kind === 'UNAVAILABLE') return req;
    }

    return runInImmediateTx(this.dataSource, async (em) => {
      const reqRepo = em.getRepository(TimeOffRequest);
      const balRepo = em.getRepository(TimeOffBalance);
      const fresh = await reqRepo.findOne({ where: { id } });
      if (!fresh) throw new NotFoundException('request vanished');
      const balance = await balRepo.findOne({
        where: {
          employeeId: fresh.employeeId,
          locationId: fresh.locationId,
          leaveType: fresh.leaveType,
        },
      });
      if (balance) {
        if (fresh.status === RequestStatus.APPROVED) {
          balance.balanceDays = round2(balance.balanceDays + fresh.days);
        } else if (fresh.status === RequestStatus.PENDING_HCM_SYNC) {
          balance.heldDays = round2(balance.heldDays - fresh.days);
        }
        await balRepo.save(balance);
      }
      fresh.status = RequestStatus.CANCELLED;
      return reqRepo.save(fresh);
    });
  }

  async listConflicts(): Promise<TimeOffRequest[]> {
    return this.requestRepo.find({
      where: { status: RequestStatus.CONFLICTED },
      order: { createdAt: 'DESC' },
    });
  }

  /** Used by cron worker to find pending rows older than backoff. */
  async findPendingForRetry(now: Date, maxAttempts: number): Promise<TimeOffRequest[]> {
    const rows = await this.requestRepo.find({
      where: { status: RequestStatus.PENDING_HCM_SYNC },
      order: { createdAt: 'ASC' },
    });
    return rows.filter((r) => {
      if (r.attempts >= maxAttempts) return true; // for final-reject path
      const backoffMs = computeBackoffMs(r.attempts);
      const last = r.lastAttemptAt?.getTime() ?? r.createdAt.getTime();
      return now.getTime() - last >= backoffMs;
    });
  }

  /** Used by cron worker to re-issue HCM call for a pending row. */
  async retryHcm(req: TimeOffRequest): Promise<{
    kind: 'APPROVED'; hcmReference: string;
  } | { kind: 'REJECTED'; reason: string } | { kind: 'UNAVAILABLE'; reason: string }> {
    const employee = await this.employeeRepo.findOne({ where: { id: req.employeeId } });
    const location = await this.locationRepo.findOne({ where: { id: req.locationId } });
    if (!employee || !location) {
      return { kind: 'REJECTED', reason: 'employee/location vanished' };
    }
    return this.callHcm(req, employee.externalEmployeeId, location.externalLocationId);
  }

  private async logHcm(
    requestId: string,
    payload: unknown,
    status: number | null,
    body: string | null,
  ): Promise<void> {
    try {
      await this.logRepo.save(
        this.logRepo.create({
          direction: HcmDirection.OUT,
          requestId,
          payload: JSON.stringify(payload),
          responseStatus: status,
          responseBody: body,
        }),
      );
    } catch (err) {
      this.logger.warn(`failed to write HCM log: ${(err as Error).message}`);
    }
  }
}

export function computeBackoffMs(attempts: number): number {
  // 1s, 4s, 15s, 60s, capped at 120s with ±20% jitter.
  const ladder = [1000, 4000, 15000, 60000, 120000];
  const base = ladder[Math.min(attempts, ladder.length - 1)];
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  return Math.max(500, base + jitter);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
