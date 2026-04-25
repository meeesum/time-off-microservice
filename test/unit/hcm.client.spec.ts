import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { HcmClient } from '../../src/hcm/hcm.client';

function make(httpResponse?: any, throwIt = false): HcmClient {
  const http = {
    post: jest.fn(() => (throwIt ? throwError(() => new Error('net down')) : of(httpResponse))),
  } as unknown as HttpService;
  return new HcmClient(http, { baseUrl: 'http://hcm.test', breakerDisabled: true });
}

describe('HcmClient', () => {
  it('APPROVED → returns hcmReference', async () => {
    const c = make({ status: 200, data: { status: 'APPROVED', hcmReference: 'HCM-7' } });
    const out = await c.submit({
      requestId: 'r', externalEmployeeId: 'E', externalLocationId: 'L',
      leaveType: 'V', startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    expect(out).toEqual({ kind: 'APPROVED', hcmReference: 'HCM-7' });
  });

  it('REJECTED status code', async () => {
    const c = make({ status: 400, data: { reason: 'no balance' } });
    const out = await c.submit({
      requestId: 'r', externalEmployeeId: 'E', externalLocationId: 'L',
      leaveType: 'V', startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    expect(out).toEqual({ kind: 'REJECTED', reason: 'no balance' });
  });

  it('REJECTED via 200 + status=REJECTED', async () => {
    const c = make({ status: 200, data: { status: 'REJECTED', reason: 'meh' } });
    const out = await c.submit({
      requestId: 'r', externalEmployeeId: 'E', externalLocationId: 'L',
      leaveType: 'V', startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    expect(out).toEqual({ kind: 'REJECTED', reason: 'meh' });
  });

  it('UNAVAILABLE on 5xx via thrown error', async () => {
    const c = make(undefined, true);
    const out = await c.submit({
      requestId: 'r', externalEmployeeId: 'E', externalLocationId: 'L',
      leaveType: 'V', startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    expect(out.kind).toBe('UNAVAILABLE');
  });

  it('cancel returns CANCELLED on 200', async () => {
    const c = make({ status: 200, data: { ok: true } });
    const out = await c.cancel({ requestId: 'r', hcmReference: 'HCM-1' });
    expect(out.kind).toBe('CANCELLED');
  });

  it('cancel returns UNAVAILABLE on 4xx response', async () => {
    const c = make({ status: 404, data: { error: 'gone' } });
    const out = await c.cancel({ requestId: 'r', hcmReference: 'HCM-1' });
    expect(out.kind).toBe('UNAVAILABLE');
  });

  it('cancel returns UNAVAILABLE on AxiosError', async () => {
    const { AxiosError } = require('axios');
    const ax = new AxiosError('axe down');
    const http = {
      post: jest.fn(() => throwError(() => ax)),
    } as unknown as import('@nestjs/axios').HttpService;
    const c = new (require('../../src/hcm/hcm.client').HcmClient)(http, { baseUrl: 'http://hcm.test', breakerDisabled: true });
    const out = await c.cancel({ requestId: 'r', hcmReference: 'HCM-1' });
    expect(out.kind).toBe('UNAVAILABLE');
    expect((out as any).reason).toContain('axe');
  });

  it('cancel returns UNAVAILABLE with non-Error throw', async () => {
    const http = {
      post: jest.fn(() => throwError(() => 'string error')),
    } as unknown as import('@nestjs/axios').HttpService;
    const c = new (require('../../src/hcm/hcm.client').HcmClient)(http, { baseUrl: 'http://hcm.test', breakerDisabled: true });
    const out = await c.cancel({ requestId: 'r', hcmReference: 'HCM-1' });
    expect(out.kind).toBe('UNAVAILABLE');
  });

  it('cancel returns UNAVAILABLE on error', async () => {
    const c = make(undefined, true);
    const out = await c.cancel({ requestId: 'r', hcmReference: 'HCM-1' });
    expect(out.kind).toBe('UNAVAILABLE');
  });

  it('isCircuitOpen is false when breaker disabled', () => {
    const c = make({ status: 200, data: { status: 'APPROVED' } });
    expect(c.isCircuitOpen()).toBe(false);
    c.resetBreaker();
  });

  it('integrates with the circuit breaker (opens after failures)', async () => {
    const http = {
      post: jest.fn(() => throwError(() => new Error('boom'))),
    } as unknown as HttpService;
    const c = new HcmClient(http, { baseUrl: 'http://hcm.test', timeoutMs: 50 });
    for (let i = 0; i < 8; i++) {
      const out = await c.submit({
        requestId: `r${i}`, externalEmployeeId: 'E', externalLocationId: 'L',
        leaveType: 'V', startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
      });
      expect(out.kind).toBe('UNAVAILABLE');
    }
    // after enough failures, circuit should be open eventually
    expect(c.isCircuitOpen()).toBe(true);
    c.resetBreaker();
  });

  it('REJECTED for invalid response shape', async () => {
    const c = make({ status: 200, data: { status: 'WHAT' } });
    const out = await c.submit({
      requestId: 'r', externalEmployeeId: 'E', externalLocationId: 'L',
      leaveType: 'V', startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    expect(out.kind).toBe('REJECTED');
  });

  it('UNAVAILABLE on unknown 5xx-ish error path', async () => {
    const c = make({ status: 504, data: {} });
    const out = await c.submit({
      requestId: 'r', externalEmployeeId: 'E', externalLocationId: 'L',
      leaveType: 'V', startDate: '2026-05-01', endDate: '2026-05-02', days: 1,
    });
    expect(out.kind).toBe('UNAVAILABLE');
  });
});
