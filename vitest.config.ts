import { configDefaults, defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  test: {
    environment: 'node',
    // The hidden sports stay fully tested; cricket-only tests stub this off.
    env: { EXPO_PUBLIC_ENABLE_NON_CRICKET_SPORTS: 'true' },
    include: ['**/*.test.ts'],
    exclude: [...configDefaults.exclude, '.e2e/**', 'dist/**'],
    // Migration suites each start a PostgreSQL WASM instance; bound resource contention.
    maxWorkers: 4,
  },
  resolve: {
    alias: {
      '@': resolve(__dirname),
    },
  },
});
