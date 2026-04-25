import { HealthController } from '../../src/health.controller';

describe('HealthController', () => {
  it('returns ok+ts', () => {
    const c = new HealthController();
    const r = c.healthz();
    expect(r.ok).toBe(true);
    expect(typeof r.ts).toBe('string');
  });
});
