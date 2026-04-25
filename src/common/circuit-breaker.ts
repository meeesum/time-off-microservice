import CircuitBreaker from 'opossum';

export interface CircuitBreakerOptions {
  timeout?: number;
  errorThresholdPercentage?: number;
  resetTimeout?: number;
  rollingCountTimeout?: number;
  rollingCountBuckets?: number;
  name?: string;
}

/**
 * Standard opossum config tuned for HCM calls:
 *  - timeout: 8s — typical HCM round trips are sub-second; 8s is "we've waited too long"
 *  - errorThresholdPercentage: 50 — open if half the calls fail
 *  - resetTimeout: 10s — try a probe call after 10s in OPEN state
 *
 * The breaker counts thrown errors; HTTP 4xx is a logical rejection (NOT a circuit failure)
 * so callers must throw for transport-level failures only and return-result for 4xx.
 */
export function createHcmCircuitBreaker<T extends unknown[], R>(
  fn: (...args: T) => Promise<R>,
  opts: CircuitBreakerOptions = {},
): CircuitBreaker<T, R> {
  return new CircuitBreaker(fn, {
    timeout: opts.timeout ?? 8000,
    errorThresholdPercentage: opts.errorThresholdPercentage ?? 50,
    resetTimeout: opts.resetTimeout ?? 10000,
    rollingCountTimeout: opts.rollingCountTimeout ?? 10000,
    rollingCountBuckets: opts.rollingCountBuckets ?? 10,
    name: opts.name ?? 'hcm-submit',
    volumeThreshold: 5,
  });
}
