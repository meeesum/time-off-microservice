import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TimeOffRequest } from './request.entity';
import { TimeOffRequestService } from './request.service';

export const MAX_ATTEMPTS_TOKEN = 'HCM_MAX_ATTEMPTS';

@Injectable()
export class HcmSyncWorker {
  private readonly logger = new Logger(HcmSyncWorker.name);
  private running = false;

  constructor(
    private readonly service: TimeOffRequestService,
    @Inject(MAX_ATTEMPTS_TOKEN) private readonly maxAttempts: number,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS)
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      this.logger.error(`worker tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Public so tests can drive it deterministically without waiting on cron.
   */
  async runOnce(): Promise<{ processed: number; settled: number; failed: number }> {
    const now = new Date();
    const due = await this.service.findPendingForRetry(now, this.maxAttempts);
    let settled = 0;
    let failed = 0;
    for (const req of due) {
      const result = await this.processOne(req);
      if (result === 'SETTLED') settled += 1;
      else if (result === 'FAILED') failed += 1;
    }
    return { processed: due.length, settled, failed };
  }

  private async processOne(req: TimeOffRequest): Promise<'SETTLED' | 'FAILED' | 'PENDING'> {
    if (req.attempts >= this.maxAttempts) {
      // Final reject — refund the held days.
      await this.service.applyOutcome(
        req.id,
        { kind: 'UNAVAILABLE', reason: 'HCM_UNREACHABLE' },
        { incrementAttempt: false, finalRejectReason: 'HCM_UNREACHABLE' },
      );
      return 'FAILED';
    }
    const outcome = await this.service.retryHcm(req);
    const updated = await this.service.applyOutcome(req.id, outcome, {
      incrementAttempt: true,
    });
    if (updated.status === 'APPROVED' || updated.status === 'REJECTED') {
      return 'SETTLED';
    }
    return 'PENDING';
  }
}
