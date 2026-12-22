// An engine's key never reaches the server (ADR 0046), through the real stack: a runner in Compose
// reads a made-up key from its secrets file, and the engine it starts in the sandbox prints that key
// in a message, a tool call, a call of the board's tools, its error output and its project's test
// output. Then everything the stack keeps or answers is searched for the key. Beside the key the
// engine prints a harmless marker, and each search has to find that, or it would prove nothing.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from '../support/test.ts';
import {
  createProject,
  dockerCompose,
  jobsOfPlanner,
  jobsOfTicket,
  pairRunner,
  read,
  report,
  signUp,
  submitBrief,
  ticketsOf,
  type Progress,
} from './gate-support.ts';
import { readTrace } from './jaeger.ts';

const testTimeoutMs = 10 * 60_000;
const pipelineTimeoutMs = 6 * 60_000;
const composeFiles = ['deploy/compose/compose.yaml', 'deploy/compose/leaky/compose.yaml'];
const secretsFile = '/var/lib/crewboard-runner/engine-keys.json';
/** Where the engine prints, as deploy/compose/leaky/agent.ts names them. */
const places = ['message', 'tool-call', 'board', 'stderr', 'tests'];

/** Made up for this run, with characters that each encoding writes differently. */
const key = `example/engine+key ${randomUUID()}`;
/** The engine works it out the same way: it cannot be told, as all it is given is redacted. */
const marker = `harmless-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;

/** `text` as programs may write it; a database dump writes bytes in hexadecimal. */
const formsOf = (text: string) => [
  ...[text, JSON.stringify(text).slice(1, -1), encodeURIComponent(text)],
  ...[Buffer.from(text).toString('base64'), Buffer.from(text).toString('hex')],
];
const holds = (searched: string, text: string) =>
  formsOf(text).some((form) => searched.includes(form));

const progress: Progress = { step: 'starting' };

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    await report(page, progress);
  }
  // The gate starts its own; until then none is left with this test's engine.
  await dockerCompose(['rm', '--stop', '--force', 'runner', 'sandbox']);
});

/** The engine for every role, set as an admin does on the Agents page. */
async function useLeakyEngine(page: Page): Promise<void> {
  const section = page.getByRole('region', { name: 'Engines for each role' });
  await section.getByRole('button', { name: 'Edit engines' }).click();
  for (const role of ['Planner', 'Builder', 'QA']) {
    await section.getByLabel(role).fill('leaky');
  }
  await section.getByRole('button', { name: 'Save engines' }).click();
  await expect(section.getByRole('status')).toHaveText('Engines saved.');
}

/** Every answer the API gives a member about the project, its runs and the organization. */
async function apiAnswers(page: Page, ticketId: string): Promise<string> {
  const { orgPath = '', projectId = '', briefId = '' } = progress;
  const project = `${orgPath}/projects/${projectId}`;
  const ticket = `${project}/tickets/${ticketId}`;
  const history = await read<{ items: { payload: { run_id?: string } }[] }>(
    page,
    `${ticket}/events?limit=100`,
  );
  const brief = await read<{ planner_run_id: string }>(page, `${project}/briefs/${briefId}`);
  const answers: unknown[] = [history, brief];
  for (const path of [
    ...[`${orgPath}/projects`, `${orgPath}/runners`, `${orgPath}/agent-profile`],
    ...[`${project}/tickets`, `${project}/briefs`, ticket, `${ticket}/review`],
  ]) {
    answers.push(await read(page, path));
  }
  const runIds = new Set([
    brief.planner_run_id,
    ...history.items.flatMap(({ payload }) => payload.run_id ?? []),
  ]);
  for (const runId of runIds) {
    const run = await read<{ jobs: { id: string }[] }>(page, `${orgPath}/runs/${runId}`);
    answers.push(run);
    for (const job of run.jobs) {
      answers.push(await read(page, `${orgPath}/runs/${runId}/jobs/${job.id}/progress`));
    }
  }
  return JSON.stringify(answers);
}

/**
 * Adds a span that holds the marker to a trace. crewboard's own spans never hold what an agent says,
 * so the marker has to be put there for the search of the traces to have something to find.
 */
async function markTrace(request: APIRequestContext, traceId: string): Promise<void> {
  const port = process.env['CREWBOARD_OTLP_HTTP_PORT'] ?? '4318';
  const start = BigInt(Date.now()) * 1_000_000n;
  const attributes = [{ key: 'service.name', value: { stringValue: 'crewboard-marker' } }];
  const span = {
    ...{ traceId, spanId: randomBytes(8).toString('hex'), name: 'marker', kind: 1 },
    ...{ startTimeUnixNano: String(start), endTimeUnixNano: String(start + 1_000_000n) },
    attributes: [{ key: 'example.marker', value: { stringValue: marker } }],
  };
  const sent = await request.post(`http://localhost:${port}/v1/traces`, {
    data: { resourceSpans: [{ resource: { attributes }, scopeSpans: [{ spans: [span] }] }] },
  });
  expect(sent.status()).toBe(200);
}

test('an engine’s key is nowhere in the database, the logs, the traces or the API', async ({
  page,
  request,
}) => {
  test.setTimeout(testTimeoutMs);
  progress.step = 'signing up';
  await signUp(page);

  progress.step = 'writing the secrets file';
  // As the README shows: into the runner's own volume, readable only by the runner's user.
  await dockerCompose(
    [
      ...['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'runner', '-c'],
      `umask 077 && cat > ${secretsFile} && chmod 600 ${secretsFile}`,
    ],
    {},
    { input: JSON.stringify({ EXAMPLE_ENGINE_KEY: key }), files: composeFiles },
  );

  progress.step = 'pairing the runner';
  const orgId = await pairRunner(page, progress, composeFiles);
  await useLeakyEngine(page);

  progress.step = 'creating the project';
  await createProject(page, progress, 'Example leak');
  progress.step = 'submitting the brief';
  await submitBrief(page, progress, {
    title: 'Leak a made-up key',
    text: 'Print the key.\n\nscript: leak-plan',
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
  const ticketId = ticket?.id ?? '';
  const jobs = await jobsOfTicket(page, progress, ticketId);
  // The first build fails, so its error output is reported; the second one's tests print the key.
  expect(jobs.filter(({ stage }) => stage === 'build').map(({ outcome }) => outcome)).toEqual([
    ...['failed', 'succeeded'],
  ]);

  progress.step = 'searching the API’s answers';
  const answers = await apiAnswers(page, ticketId);
  // A failed run's message, which quotes the error output, is stored but not shown.
  for (const place of places.filter((name) => name !== 'stderr')) {
    expect(answers, `the API shows the marker of the ${place}`).toContain(`${marker}-${place}`);
  }
  expect(holds(answers, key), 'the API answers the key').toBe(false);

  progress.step = 'searching the databases';
  // Every database of the stack, so Temporal's histories too, which hold their payloads as bytes.
  const dump = await dockerCompose([
    ...['exec', '-T', 'postgres', 'sh', '-c'],
    'pg_dumpall --username "$POSTGRES_USER" --no-role-passwords',
  ]);
  for (const place of places) {
    expect(holds(dump, `${marker}-${place}`), `the dump holds the marker of the ${place}`).toBe(
      true,
    );
  }
  // An ID from a workflow's input: Temporal's payloads are searched, not only crewboard's tables.
  expect(dump.includes(Buffer.from(orgId).toString('hex')), 'the dump holds payloads').toBe(true);
  expect(holds(dump, key), 'the databases hold the key').toBe(false);

  progress.step = 'searching the logs';
  const logs = await dockerCompose(['logs', '--no-color']);
  for (const service of ['server', 'worker', 'runner', 'sandbox']) {
    expect(logs, `the logs of the ${service} are there`).toMatch(new RegExp(`^${service}-1 `, 'm'));
  }
  expect(logs).toContain(`${marker}-stderr`);
  expect(holds(logs, key), 'the logs hold the key').toBe(false);

  progress.step = 'searching the traces';
  const planner = await jobsOfPlanner(page, progress);
  const traceIds = new Set(
    [...planner, ...jobs].map(
      ({ trace_url }) => /\/trace\/([0-9a-f]{32})$/.exec(trace_url ?? '')?.[1],
    ),
  );
  for (const traceId of traceIds) {
    if (traceId === undefined) {
      throw new Error('A job has no trace.');
    }
    await markTrace(request, traceId);
    let trace = '';
    await expect
      .poll(
        async () => {
          const found = await readTrace(request, traceId);
          trace = found.ok() ? await found.text() : '';
          return trace.includes(marker) && trace.includes('crewboard-runner');
        },
        { timeout: 45_000, intervals: [1_000] },
      )
      .toBe(true);
    expect(holds(trace, key), 'a trace holds the key').toBe(false);
  }
});
