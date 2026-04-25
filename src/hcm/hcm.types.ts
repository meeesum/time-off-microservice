export interface HcmSubmitPayload {
  requestId: string;
  externalEmployeeId: string;
  externalLocationId: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  days: number;
}

export type HcmSubmitOutcome =
  | { kind: 'APPROVED'; hcmReference: string }
  | { kind: 'REJECTED'; reason: string }
  | { kind: 'UNAVAILABLE'; reason: string };

export interface HcmCancelPayload {
  requestId: string;
  hcmReference: string;
}

export type HcmCancelOutcome =
  | { kind: 'CANCELLED' }
  | { kind: 'UNAVAILABLE'; reason: string };
