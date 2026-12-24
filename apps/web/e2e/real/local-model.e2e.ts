// The smoke test with a real model (docs/local-models.md): the reference agent takes one small brief
// from its plan to a merged change, asking a model that Ollama runs on this machine. It is skipped
// unless it is asked for, since no model is started or downloaded by CI. It approves everything,
// which is fine in a project made for it and says nothing about how good the work is.
//
//   CREWBOARD_MODEL_SMOKE=true    run it
//   CREWBOARD_MODEL_RECORD=true   record the run too, for the fake model to play
//   CREWBOARD_OLLAMA_HOST         where Ollama is, as deploy/compose/ollama/compose.yaml reads it
import { expect, test } from '../support/test.ts';
import {
  approveUntilDone,
  createProject,
  dockerCompose,
  pairRunner,
  read,
  report,
  signUp,
  submitBrief,
  useEngineForAllRoles,
  type Progress,
} from './gate-support.ts';

/** A model without a graphics card may take a minute for each of its answers, and longer. */
const planTimeoutMs = 2 * 60 * 60_000;
const pipelineTimeoutMs = 3 * 60 * 60_000;
const testTimeoutMs = planTimeoutMs + pipelineTimeoutMs + 10 * 60_000;

const wanted = process.env['CREWBOARD_MODEL_SMOKE'] === 'true';
const records = process.env['CREWBOARD_MODEL_RECORD'] === 'true';
const files = [
  ...['deploy/compose/compose.yaml', 'deploy/compose/ollama/compose.yaml'],
  ...(records ? ['deploy/compose/ollama/record.yaml'] : []),
];
const recorder = records ? ['model-recorder'] : [];

const progress: Progress = { step: 'starting' };

test.skip(!wanted, 'Needs a real model: set CREWBOARD_MODEL_SMOKE=true.');

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    await report(page, progress);
    // The API does not show an agent's reason for failing, which here is what a person looks for.
    const failures = `SELECT stage, attempt, result->>'message' AS message FROM stage_jobs
      WHERE outcome = 'failed' AND project_id::text = '${progress.projectId ?? ''}' ORDER BY completed_at`;
    const psql = ['psql', '--username', 'postgres', '--dbname', 'crewboard', '--command', failures];
    process.stdout.write(await dockerCompose(['exec', '-T', 'postgres', ...psql]));
  }
  if (records) {
    // It says how much was recorded, and why it stopped if it did.
    process.stdout.write(await dockerCompose(['logs', '--no-color', ...recorder], {}, { files }));
  }
  // Ollama stays up, with the model it has loaded.
  const services = ['runner', 'sandbox', ...recorder];
  await dockerCompose(['rm', '--stop', '--force', ...services], {}, { files });
});

test('a local model takes a brief from plan to merged', async ({ page }) => {
  test.setTimeout(testTimeoutMs);
  progress.step = 'signing up';
  await signUp(page);
  progress.step = 'pairing the runner';
  await pairRunner(page, progress, files);
  await useEngineForAllRoles(page, 'reference');

  progress.step = 'creating the project';
  await createProject(page, progress, 'Example local model');
  progress.step = 'submitting the brief';
  await submitBrief(page, progress, {
    title: 'Say goodbye',
    text: 'Add a way to say goodbye to a person by name. Like the greeting, it refuses an empty name. One ticket is enough.',
  });

  progress.step = 'waiting for the plan';
  // The planner may need more than one of its attempts.
  const { orgPath = '', projectId = '', briefId = '' } = progress;
  const brief = `${orgPath}/projects/${projectId}/briefs/${briefId}`;
  const statusOf = async () => (await read<{ status: string }>(page, brief)).status;
  await expect.poll(statusOf, { timeout: planTimeoutMs, intervals: [5_000] }).not.toBe('planning');
  expect(await statusOf()).toBe('proposed');
  progress.step = 'approving the plan';
  await page.getByRole('button', { name: 'Approve plan' }).click({ timeout: 90_000 });
  await expect(page.getByRole('link', { name: 'See the tickets on the board' })).toBeVisible();

  progress.step = 'approving each change as it reaches review';
  expect(await approveUntilDone(page, progress, pipelineTimeoutMs)).toBeGreaterThan(0);
});
