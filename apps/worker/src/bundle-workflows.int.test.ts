// The bundle the worker's image is built with: made by the same script, run by a real worker.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from '@temporalio/worker';
import { expect, it } from 'vitest';
import { discardedWorkflowSpans, quietRuntime } from './test-support/temporal.ts';
import { workflowSource, workflowsPath } from './workflow-source.ts';

const script = fileURLToPath(new URL('./bundle-workflows.ts', import.meta.url));
const run = promisify(execFile);

it('writes a bundle that replays a ticket’s history', { timeout: 120_000 }, async () => {
  quietRuntime();
  const folder = await mkdtemp(join(tmpdir(), 'crewboard-bundle-'));
  try {
    const path = join(folder, 'workflow-bundle.js');
    await run(process.execPath, [script, path]);
    const { workflowBundle } = workflowSource(path);
    const history: unknown = JSON.parse(
      await readFile(
        new URL('./workflows/histories/ticket-pipeline-v1.json', import.meta.url),
        'utf8',
      ),
    );
    await expect(
      Worker.runReplayHistory(
        {
          sinks: discardedWorkflowSpans,
          ...(workflowBundle === undefined ? {} : { workflowBundle }),
        },
        history,
      ),
    ).resolves.toBeUndefined();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it('needs a file to write to', { timeout: 60_000 }, async () => {
  await expect(run(process.execPath, [script])).rejects.toMatchObject({ code: 1 });
});

it('is replaced by the source when the worker runs without one', () => {
  expect(workflowSource(undefined)).toEqual({ workflowsPath });
});
