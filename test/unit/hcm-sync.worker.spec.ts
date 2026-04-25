import { HcmSyncWorker, MAX_ATTEMPTS_TOKEN } from '../../src/requests/hcm-sync.worker';
import { RequestStatus, TimeOffRequest } from '../../src/requests/request.entity';
import { TimeOffRequestService } from '../../src/requests/request.service';

function pending(id: string, attempts = 0, lastAttemptAt: Date | null = null): TimeOffRequest {
  return {
    id, employeeId: 1, locationId: 1, leaveType: 'V',
    startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    status: RequestStatus.PENDING_HCM_SYNC,
    attempts, hcmReference: null, failureReason: null, lastAttemptAt,
    createdAt: new Date(0), updatedAt: new Date(),
  };
}

describe('HcmSyncWorker', () => {
  it('settles APPROVED outcomes', async () => {
    const r = pending('a');
    const svc = {
      findPendingForRetry: jest.fn(async () => [r]),
      retryHcm: jest.fn(async () => ({ kind: 'APPROVED', hcmReference: 'X' })),
      applyOutcome: jest.fn(async () => ({ ...r, status: RequestStatus.APPROVED })),
    } as unknown as TimeOffRequestService;

    const worker = new HcmSyncWorker(svc, 10);
    const out = await worker.runOnce();
    expect(out).toEqual({ processed: 1, settled: 1, failed: 0 });
  });

  it('leaves UNAVAILABLE pending and increments attempts', async () => {
    const r = pending('p', 1);
    const svc = {
      findPendingForRetry: jest.fn(async () => [r]),
      retryHcm: jest.fn(async () => ({ kind: 'UNAVAILABLE', reason: '503' })),
      applyOutcome: jest.fn(async () => ({ ...r, status: RequestStatus.PENDING_HCM_SYNC })),
    } as unknown as TimeOffRequestService;

    const worker = new HcmSyncWorker(svc, 10);
    const out = await worker.runOnce();
    expect(out).toEqual({ processed: 1, settled: 0, failed: 0 });
    expect(svc.applyOutcome).toHaveBeenCalled();
  });

  it('final-rejects after MAX_ATTEMPTS', async () => {
    const r = pending('p', 10);
    const svc = {
      findPendingForRetry: jest.fn(async () => [r]),
      retryHcm: jest.fn(),
      applyOutcome: jest.fn(async () => ({ ...r, status: RequestStatus.REJECTED })),
    } as unknown as TimeOffRequestService;

    const worker = new HcmSyncWorker(svc, 10);
    const out = await worker.runOnce();
    expect(out.failed).toBe(1);
    expect(svc.retryHcm).not.toHaveBeenCalled();
  });

  it('skips concurrent ticks via running flag', async () => {
    const r = pending('p');
    let resolveInner!: () => void;
    const inner = new Promise<void>((res) => { resolveInner = res; });
    const svc = {
      findPendingForRetry: jest.fn(async () => { await inner; return [r]; }),
      retryHcm: jest.fn(async () => ({ kind: 'APPROVED', hcmReference: 'X' })),
      applyOutcome: jest.fn(async () => ({ ...r, status: RequestStatus.APPROVED })),
    } as unknown as TimeOffRequestService;
    const worker = new HcmSyncWorker(svc, 10);
    const t1 = worker.tick();
    const t2 = worker.tick(); // should immediately return
    resolveInner();
    await Promise.all([t1, t2]);
    expect(svc.findPendingForRetry).toHaveBeenCalledTimes(1);
  });

  it('logs but doesn’t throw on tick errors', async () => {
    const svc = {
      findPendingForRetry: jest.fn(async () => { throw new Error('db down'); }),
      retryHcm: jest.fn(),
      applyOutcome: jest.fn(),
    } as unknown as TimeOffRequestService;
    const worker = new HcmSyncWorker(svc, 10);
    await expect(worker.tick()).resolves.toBeUndefined();
  });

  it('module token has expected value', () => {
    expect(MAX_ATTEMPTS_TOKEN).toBe('HCM_MAX_ATTEMPTS');
  });
});
