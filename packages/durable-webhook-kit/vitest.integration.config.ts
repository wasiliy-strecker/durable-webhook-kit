import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    coverage: {
      include: ['src/postgres/**/*.ts'],
      provider: 'v8',
      reporter: ['text'],
      thresholds: {
        branches: 85,
        functions: 90,
        lines: 90,
        statements: 90,
      },
    },
    environment: 'node',
    hookTimeout: 120_000,
    include: ['test/**/*.integration.test.ts'],
    testTimeout: 30_000,
  },
})
