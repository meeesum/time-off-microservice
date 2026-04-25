import { createHcmCircuitBreaker } from '../../src/common/circuit-breaker';

describe('createHcmCircuitBreaker', () => {
  it('wraps the function and returns its result on success', async () => {
    const fn = jest.fn(async (n: number) => n * 2);
    const breaker = createHcmCircuitBreaker(fn);
    await expect(breaker.fire(3)).resolves.toBe(6);
    expect(fn).toHaveBeenCalled();
    breaker.shutdown();
  });

  it('opens after sustained failures', async () => {
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      throw new Error('boom');
    };
    const breaker = createHcmCircuitBreaker(flaky, {
      errorThresholdPercentage: 1,
      resetTimeout: 10000,
      timeout: 100,
    });
    // volumeThreshold is 5, so we need at least 5 failures.
    for (let i = 0; i < 6; i++) {
      await expect(breaker.fire()).rejects.toThrow();
    }
    expect(breaker.opened).toBe(true);
    breaker.shutdown();
  });
});
