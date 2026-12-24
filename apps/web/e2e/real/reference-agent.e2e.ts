// The reference agent (ADRs 0047 and 0048) takes a brief from its plan to a merged change through the
// real stack, in all three roles: from its image, in the sandbox, with its model reached through the
// runner's gateway alone. A person approves the plan and the change. The model is a fake that answers only what is recorded, with replies written by hand, so
// this shows that the parts fit together and nothing about a model. The engine's plain settings must
// not reach the server, and that search has to find what the agent said, or it would prove nothing.
import { randomUUID } from 'node:crypto';
import { expect, test } from '../support/test.ts';
import {
  approveUntilDone,
  copyRepositoryToRunner,
  createProject,
  dockerCompose,
  inRunner,
  jobsOfTicket,
  pairRunner,
  report,
  signUp,
  submitBrief,
  ticketsOf,
  useEngineForAllRoles,
  type Progress,
} from './gate-support.ts';

const testTimeoutMs = 10 * 60_000;
const pipelineTimeoutMs = 6 * 60_000;
const files = ['deploy/compose/compose.yaml', 'deploy/compose/fake-model/compose.yaml'];
/** As deploy/compose/fake-model/engines.json sets them. */
const settings = ['fake-model:11434', 'example-model:7b'];
/** From the recording's build, apps/agent/test-support/recordings/brief.json. */
const said = 'Adds farewell(), which says goodbye to a person by name';

const progress: Progress = { step: 'starting' };

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    await report(page, progress);
    // It says which request it refused, and how that differs from the recorded one.
    process.stdout.write(await dockerCompose(['logs', '--no-color', 'fake-model'], {}, { files }));
  }
  // The next test starts its own; until then none is left with this test's engine.
  const services = ['runner', 'sandbox', 'fake-model'];
  await dockerCompose(['rm', '--stop', '--force', ...services], {}, { files });
});

test('the reference agent takes a brief from plan to merged', async ({ page }) => {
  test.setTimeout(testTimeoutMs);
  progress.step = 'signing up';
  await signUp(page);
  progress.step = 'pairing the runner';
  const orgId = await pairRunner(page, progress, files);
  await useEngineForAllRoles(page, 'reference');

  progress.step = 'creating the project';
  const projectId = await createProject(page, progress, 'Example farewell');
  progress.step = 'submitting the brief';
  await submitBrief(page, progress, {
    title: 'Say goodbye',
    // As recorded, or the fake model refuses the planner's first question.
    text: 'Add a way to say goodbye to a person by name. Like the greeting, it refuses an empty name.',
  });
  progress.step = 'approving the plan';
  await page.getByRole('button', { name: 'Approve plan' }).click({ timeout: 90_000 });
  await expect(page.getByRole('link', { name: 'See the tickets on the board' })).toBeVisible();

  progress.step = 'approving the change when it reaches review';
  expect(await approveUntilDone(page, progress, pipelineTimeoutMs)).toBe(1);
  const [ticket] = await ticketsOf(page, progress);
  expect(ticket?.title).toBe('Add a farewell function');
  const jobs = await jobsOfTicket(page, progress, ticket?.id ?? '');
  // At the first attempt: the tests passed on the build, and on what the check corrected.
  expect(jobs.map(({ stage, outcome }) => [stage, outcome]).sort()).toEqual([
    ['build', 'succeeded'],
    ['qa', 'succeeded'],
  ]);

  progress.step = 'checking main in the runner’s container';
  const folder = `/tmp/reference-${randomUUID()}`;
  await copyRepositoryToRunner(orgId, projectId, folder);
  const merged = await inRunner(
    'git --git-dir="$1" show main:src/farewell.js',
    `${folder}/${projectId}.git`,
  );
  // Only the check's correction refuses an empty name.
  expect(merged).toContain('A name is needed to say goodbye.');

  progress.step = 'asking the fake model for its report';
  const script =
    "fetch('http://127.0.0.1:11434/report').then((r) => r.text()).then((t) => console.log(t))";
  const asked = await dockerCompose(
    ['exec', '-T', 'fake-model', 'node', '-e', script],
    {},
    { files },
  );
  expect(JSON.parse(asked)).toEqual({ left: 0, refused: [] });

  progress.step = 'searching the databases';
  const dump = await dockerCompose([
    ...['exec', '-T', 'postgres', 'sh', '-c'],
    'pg_dumpall --username "$POSTGRES_USER" --no-role-passwords',
  ]);
  expect(dump).toContain(said);
  for (const setting of settings) {
    // A dump writes the bytes of Temporal's payloads in hexadecimal.
    for (const form of [setting, Buffer.from(setting).toString('hex')]) {
      expect(dump.includes(form), `the databases hold ${setting}`).toBe(false);
    }
  }
});
