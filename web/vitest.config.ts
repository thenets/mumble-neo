import { defineConfig } from 'vitest/config'

// Unit tests for pure modules (framing, datagram, reorder, playout, gate,
// reducers, contracts, the fake engine). They run in Node: anything that needs
// a browser belongs in the Playwright suites instead.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'build/**/*.test.ts'],
  },
})
