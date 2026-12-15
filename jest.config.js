module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/tests'],
  testMatch: [
    '**/__tests__/**/*.ts',
    '**/?(*.)+(spec|test).ts'
  ],
  transformIgnorePatterns: [
    'node_modules/(?!(@exodus/bytes)/)'
  ],
  moduleNameMapper: {
    // autotask-node is no longer a dependency; legacy tests jest.mock() it.
    '^autotask-node$': '<rootDir>/tests/stubs/autotask-node.ts',
    // jose is ESM-only; Jest's CommonJS runtime can't load it on Node < 24.9.
    // Tests that exercise Cloudflare Access mock it (see tests/auth.test.ts).
    '^jose$': '<rootDir>/tests/stubs/jose.ts',
    '^(\\.{1,2}/.*)\\.js$': '$1'
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts'
  ],
  coverageThreshold: {
    global: {
      branches: 5,
      functions: 20,
      lines: 10,
      statements: 10
    }
  },
  coverageReporters: ['text', 'lcov', 'html'],
  setupFilesAfterEnv: ['<rootDir>/tests/setup.ts']
}; 