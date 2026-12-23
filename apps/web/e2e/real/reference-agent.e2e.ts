// The reference agent (ADR 0047) builds a ticket through the real stack: from its image, in the
// sandbox, with its model reached through the runner's gateway alone. The simulated agent plans and
// checks. The model is a fake that answers only what is recorded, with replies written by hand, so
// this shows that the parts fit together and nothing about a model. The engine's plain settings must
// not reach the server, and that search has to find what the agent said, or it would prove nothing.
import type { Page } from '@playwright/test';
import { expect, test } from '../support/test.ts';
import {
  createProject,
  dockerCompose,
  jobsOfTicket,
  pairRunner,
  report,
  signUp,
  submitBrief,
  ticketsOf,
  type Progress,
} from './gate-support.ts';

const testTimeoutMs = 10 * 60_000;
const pipelineTimeoutMs = 6 * 60_000;
const files = ['deploy/compose/compose.yaml', 'deploy/compose/fake-model/compose.yaml'];
/** As deploy/compose/fake-model/engines.json sets them. */
const settings = ['fake-model:11434', 'example-model:7b'];
/** From the recording's plan, apps/agent/test-support/recordings/farewell.json. */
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

async function buildWithReferenceAgent(page: Page): Promise<void> {
  const section = page.getByRole('region', { name: 'Engines for each role' });
  await section.getByRole('button', { name: 'Edit engines' }).click();
  await section.getByLabel('Builder').fill('reference');
  await section.getByRole('button', { name: 'Save engines' }).click();
  await expect(section.getByRole('status')).toHaveText('Engines saved.');
}

test('the reference agent builds a ticket in the sandbox', async ({ page }) => {
  test.setTimeout(testTimeoutMs);
  progress.step = 'signing up';
  await signUp(page);
  progress.step = 'pairing the runner';
  await pairRunner(page, progress, files);
  await buildWithReferenceAgent(page);

  progress.step = 'creating the project';
  await createProject(page, progress, 'Example farewell');
  progress.step = 'submitting the brief';
  await submitBrief(page, progress, {
    title: 'Say goodbye',
    text: 'Say goodbye to a person by name.\n\nscript: demo-farewell-plan',
  });
  progress.step = 'approving the plan';
  await page.getByRole('button', { name: 'Approve plan' }).click({ timeout: 90_000 });
  await expect(page.getByRole('link', { name: 'See the tickets on the board' })).toBeVisible();

  progress.step = 'waiting for the change to reach review';
  await expect
    .poll(async () => (await ticketsOf(page, progress)).map(({ status }) => status), {
      ...{ timeout: pipelineTimeoutMs, intervals: [2_000] },
    })
    .toEqual(['in_review']);
  const [ticket] = await ticketsOf(page, progress);
  const jobs = await jobsOfTicket(page, progress, ticket?.id ?? '');
  // At the first attempt: its tests passed, and the check found nothing to correct.
  expect(jobs.map(({ stage, outcome }) => [stage, outcome]).sort()).toEqual([
    ['build', 'succeeded'],
    ['qa', 'succeeded'],
  ]);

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
