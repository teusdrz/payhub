import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 60_000,
    pool: 'forks',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/main.ts',
        'src/cli/**',
        'src/infra/database/migrate.ts',
        'src/infra/database/client.ts',
      ],
      reporter: ['text', 'html'],
    },
  },
});
