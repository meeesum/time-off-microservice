import { HttpService } from '@nestjs/axios';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AxiosError, AxiosResponse } from 'axios';
import type CircuitBreaker from 'opossum';
import { firstValueFrom } from 'rxjs';
import { createHcmCircuitBreaker } from '../common/circuit-breaker';
import {
  HcmCancelOutcome,
  HcmCancelPayload,
  HcmSubmitOutcome,
  HcmSubmitPayload,
} from './hcm.types';

export const HCM_CONFIG = 'HCM_CONFIG';

export interface HcmConfig {
  baseUrl: string;
  /** Disable the circuit breaker (useful for some tests). */
  breakerDisabled?: boolean;
  /** Override breaker timeout. */
  timeoutMs?: number;
}

interface HcmRawSubmitResponse {
  status: 'APPROVED' | 'REJECTED';
  hcmReference?: string;
  reason?: string;
}

@Injectable()
export class HcmClient {
  private readonly logger = new Logger(HcmClient.name);
  private readonly breaker?: CircuitBreaker<[HcmSubmitPayload], AxiosResponse<HcmRawSubmitResponse>>;

  constructor(
    private readonly http: HttpService,
    @Inject(HCM_CONFIG) private readonly config: HcmConfig,
  ) {
    if (!config.breakerDisabled) {
      this.breaker = createHcmCircuitBreaker(
        (payload: HcmSubmitPayload) => this.rawSubmit(payload),
        { timeout: config.timeoutMs },
      );
      this.breaker.on('open', () => this.logger.warn('HCM circuit OPEN'));
      this.breaker.on('halfOpen', () => this.logger.log('HCM circuit HALF-OPEN'));
      this.breaker.on('close', () => this.logger.log('HCM circuit CLOSED'));
    }
  }

  isCircuitOpen(): boolean {
    return this.breaker?.opened === true;
  }

  /** Force-close the breaker. Used by tests after recovery. */
  resetBreaker(): void {
    this.breaker?.close();
  }

  private async rawSubmit(
    payload: HcmSubmitPayload,
  ): Promise<AxiosResponse<HcmRawSubmitResponse>> {
    return firstValueFrom(
      this.http.post<HcmRawSubmitResponse>(
        `${this.config.baseUrl}/hcm/time-off`,
        {
          externalEmployeeId: payload.externalEmployeeId,
          externalLocationId: payload.externalLocationId,
          leaveType: payload.leaveType,
          startDate: payload.startDate,
          endDate: payload.endDate,
          days: payload.days,
        },
        {
          headers: { 'Idempotency-Key': payload.requestId },
          // Throw on 5xx so the circuit breaker counts them.
          // Returns response on 4xx so we can treat them as logical rejections.
          validateStatus: (status) => status < 500,
        },
      ),
    );
  }

  async submit(payload: HcmSubmitPayload): Promise<HcmSubmitOutcome> {
    let response: AxiosResponse<HcmRawSubmitResponse>;
    try {
      response = this.breaker
        ? await this.breaker.fire(payload)
        : await this.rawSubmit(payload);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'unknown HCM transport error';
      this.logger.warn(`HCM submit transport failure: ${message}`);
      return { kind: 'UNAVAILABLE', reason: message };
    }

    if (response.status >= 200 && response.status < 300) {
      const body = response.data;
      if (body.status === 'APPROVED') {
        return {
          kind: 'APPROVED',
          hcmReference: body.hcmReference ?? payload.requestId,
        };
      }
      if (body.status === 'REJECTED') {
        return {
          kind: 'REJECTED',
          reason: body.reason ?? 'rejected by HCM',
        };
      }
      return { kind: 'REJECTED', reason: 'invalid HCM response shape' };
    }

    if (response.status === 400 || response.status === 422) {
      const reason =
        (response.data && response.data.reason) ??
        `HCM ${response.status}`;
      return { kind: 'REJECTED', reason };
    }

    return {
      kind: 'UNAVAILABLE',
      reason: `HCM responded with ${response.status}`,
    };
  }

  async cancel(payload: HcmCancelPayload): Promise<HcmCancelOutcome> {
    try {
      const response = await firstValueFrom(
        this.http.post(
          `${this.config.baseUrl}/hcm/time-off/${payload.hcmReference}/cancel`,
          { requestId: payload.requestId },
          {
            headers: { 'Idempotency-Key': `${payload.requestId}:cancel` },
            validateStatus: (status) => status < 500,
          },
        ),
      );
      if (response.status >= 200 && response.status < 300) {
        return { kind: 'CANCELLED' };
      }
      return {
        kind: 'UNAVAILABLE',
        reason: `HCM cancel responded with ${response.status}`,
      };
    } catch (err) {
      const message =
        err instanceof AxiosError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'unknown error';
      return { kind: 'UNAVAILABLE', reason: message };
    }
  }
}
