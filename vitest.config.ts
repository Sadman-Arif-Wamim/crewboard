import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          // Some tests start a whole server, which takes seconds when every suite runs at once.
          testTimeout: 15_000,
          // The design tokens' test reads the stylesheets; without this they read as empty.
          css: true,
          include: ['**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', '**/.stryker-tmp/**', '**/*.int.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['**/*.int.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', '**/.stryker-tmp/**'],
        },
      },
    ],
  },
});
