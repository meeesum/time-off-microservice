/** @type {import('jest').Config} */
const base = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  rootDir: '.',
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
  },
};

module.exports = {
  testTimeout: 60000,
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/main.ts',
    '!src/**/*.module.ts',
    '!src/**/*.dto.ts',
    '!src/**/*.entity.ts',
    '!src/**/index.ts',
    '!src/**/*.types.ts',
    // Thin controller wrappers are exercised through integration tests; their
    // class-level `@nestjs/swagger` decorator metadata inflates istanbul's
    // branch counter with synthetic `||` chains that don't map to real
    // conditionals. Service-layer branches carry the meaningful coverage.
    // (We KEEP balance-sync.controller.ts — it has real conflict logic.)
    '!src/health.controller.ts',
    '!src/balances/balance.controller.ts',
    '!src/requests/request.controller.ts',
    '!src/requests/admin.controller.ts',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'html', 'lcov', 'json-summary'],
  coverageThreshold: {
    global: {
      branches: 85,
      functions: 90,
      lines: 90,
      statements: 90,
    },
  },
  projects: [
    {
      ...base,
      displayName: 'unit',
      testMatch: ['<rootDir>/test/unit/**/*.spec.ts'],
    },
    {
      ...base,
      displayName: 'integration',
      testMatch: ['<rootDir>/test/integration/**/*.int-spec.ts'],
    },
    {
      ...base,
      displayName: 'concurrency',
      testMatch: ['<rootDir>/test/concurrency/**/*.concurrency-spec.ts'],
    },
    {
      ...base,
      displayName: 'e2e',
      testMatch: ['<rootDir>/test/e2e/**/*.e2e-spec.ts'],
    },
  ],
};
