import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores([
    '**/dist/',
    '**/coverage/',
    '**/reports/',
    '**/.stryker-tmp/',
    '**/playwright-report/',
    '**/test-results/',
    // Written by openapi-typescript and checked by `pnpm sdk:check`; it is still type-checked.
    'packages/sdk/src/generated/',
    // Seeds are whole projects copied into new repositories, outside any tsconfig; their own
    // tests check them (apps/worker/src/repositories/seeds.int.test.ts).
    'apps/worker/seeds/',
  ]),
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['eslint.config.js'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      // A `default` branch does not excuse a missing case; switches end in assertNever.
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSEnumDeclaration',
          message: 'Use an `as const` object or a union type instead of an enum.',
        },
      ],
    },
  },
  // Only the git package's process module (ADR 0025) and the runner's programs module (ADR 0029) start programs,
  // from an argument array without a shell and with an allowlisted environment. Tests may spawn
  // processes, as they start the apps themselves. Before
  // the workflow block, whose stricter no-restricted-imports replaces this one for workflows.
  {
    files: ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts', 'packages/git/src/process-group.ts', 'apps/runner/src/programs.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:child_process',
              message:
                'Run git through @crewboard/git, and a job’s programs through the runner’s programs.ts; nothing else starts programs.',
            },
            {
              name: 'child_process',
              message:
                'Run git through @crewboard/git, and a job’s programs through the runner’s programs.ts; nothing else starts programs.',
            },
          ],
        },
      ],
    },
  },
  // The reference agent runs no programs and reaches files only over ACP, where the runner decides
  // (ADR 0047). One file looks at the disk itself, for names alone: ACP cannot list a folder. It
  // stays under the rule above.
  {
    files: ['apps/agent/src/**/*.ts'],
    ignores: ['**/*.test.ts', 'apps/agent/src/listing.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(node:)?(child_process|cluster|worker_threads|vm)$',
              message: 'The reference agent runs no programs.',
            },
            {
              regex: '^(node:)?fs(/promises)?$',
              message: 'Read and write files over ACP; only listing.ts lists their names.',
            },
          ],
        },
      ],
    },
  },
  // Workflow code is replayed from history and must be deterministic (ADR 0004): no I/O, clock,
  // randomness or host APIs. Temporal's sandbox catches some of this at run time; these imports
  // are refused before then. Activities are referenced by type only, through proxyActivities.
  {
    files: [
      'apps/worker/src/workflows/**/*.ts',
      'apps/worker/src/test-support/changed-workflows/**/*.ts',
    ],
    // Tests drive workflows from outside the sandbox, with the client, worker and real time.
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^node:',
              message: 'Workflow code cannot perform I/O; do it in an activity.',
            },
            {
              regex: '^@temporalio/(worker|client|activity|testing)$',
              message: 'Workflow code may import only @temporalio/workflow from the Temporal SDK.',
            },
            {
              regex: '^@crewboard/(db|telemetry)$|^@crewboard/kernel/system$',
              message: 'Workflow code cannot reach adapters or real clocks; use an activity.',
            },
            {
              regex: '/activities/',
              allowTypeImports: true,
              message: 'Import activities as types and call them through proxyActivities.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'Date', message: 'Use workflow time: sleep and condition, not Date.' },
        { name: 'setTimeout', message: 'Use sleep from @temporalio/workflow.' },
        { name: 'setInterval', message: 'Use sleep from @temporalio/workflow.' },
        { name: 'fetch', message: 'Workflow code cannot perform I/O; do it in an activity.' },
        { name: 'process', message: 'Workflow code cannot read the host environment.' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Math', property: 'random', message: 'Workflow code cannot use randomness.' },
      ],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat['recommended-latest']],
    rules: {
      // TanStack Router stops navigation by throwing its redirects from beforeLoad.
      '@typescript-eslint/only-throw-error': [
        'error',
        { allow: [{ from: 'package', package: '@tanstack/router-core', name: 'Redirect' }] },
      ],
    },
  },
  // The board reaches the API only through the generated SDK (packages/sdk), which adds
  // idempotency keys, retries and timeouts that a bare request would skip.
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'fetch', message: 'Call the API through the SDK, in src/api.ts.' },
        { name: 'XMLHttpRequest', message: 'Call the API through the SDK, in src/api.ts.' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'window', property: 'fetch', message: 'Call the API through the SDK.' },
        { object: 'globalThis', property: 'fetch', message: 'Call the API through the SDK.' },
      ],
    },
  },
  // Last, so it switches off every rule that would conflict with Prettier.
  prettier,
);
