import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests.
// Allow 15s per test so parallel SQLite/git/subprocess suites do not flake under Windows CI I/O contention.
export default defineConfig({
  resolve: { dedupe: ['react', 'react-dom'] },
  test: { include: ['tests/**/*.spec.{ts,tsx}'], testTimeout: 15_000 },
})
