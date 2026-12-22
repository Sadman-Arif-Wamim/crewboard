// The phase 1 gate: one paragraph becomes merged commits through the real stack, a runner
// included. The agents are the built-in simulated ones, playing the demo's scripts over real ACP
// and MCP with real capability tokens; the person and their passkey are made here and thrown away.
import { randomUUID } from 'node:crypto';
import { expect, test } from '../support/test.ts';
import {
  copyRepositoryToRunner,
  createProject,
  demoBrief,
  inRunner,
  jobsOfPlanner,
  jobsOfTicket,
  pairRunner,
  report,
  signUp,
  submitBrief,
  ticketsOf,
  type GateJob,
  type Progress,
} from './gate-support.ts';
import { readTrace } from './jaeger.ts';

/** Starting the runner takes a minute at most; the five pipelines take a few more. */
const gateTimeoutMs = 12 * 60_000;
/** Less than the whole test's, so a stuck pipeline is reported while there is time left. */
const pipelinesTimeoutMs = 7 * 60_000;

const progress: Progress = { step: 'starting' };

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    await report(page, progress);
  }
});

test('a brief becomes merged commits, built by simulated agents and approved by a person', async ({
  page,
  request,
}) => {
  test.setTimeout(gateTimeoutMs);

  progress.step = 'signing up';
  await signUp(page);

  progress.step = 'pairing the runner';
  const orgId = await pairRunner(page, progress);

  progress.step = 'creating the project';
  const projectId = await createProject(page, progress, 'Demo greeter');

  progress.step = 'submitting the brief';
  await submitBrief(page, progress, {
    title: 'Greet people properly',
    text: await demoBrief(),
  });

  progress.step = 'approving the plan';
  await page.getByRole('button', { name: 'Approve plan' }).click({ timeout: 90_000 });
  await expect(page.getByRole('link', { name: 'See the tickets on the board' })).toBeVisible();

  progress.step = 'approving each change as it reaches review';
  const approved = new Set<string>();
  const deadline = Date.now() + pipelinesTimeoutMs;
  for (;;) {
    const tickets = await ticketsOf(page, progress);
    expect(tickets.filter((ticket) => ticket.status === 'blocked')).toEqual([]);
    if (tickets.length === 5 && tickets.every((ticket) => ticket.status === 'done')) {
      break;
    }
    expect(Date.now(), 'every ticket is Done in time').toBeLessThan(deadline);
    const waiting = tickets.find(
      (ticket) => ticket.status === 'in_review' && !approved.has(ticket.id),
    );
    if (waiting === undefined) {
      await page.waitForTimeout(1_000);
      continue;
    }
    await page.goto(`/projects/${projectId}/tickets/${waiting.id}`);
    const review = page.getByRole('dialog').getByRole('region', { name: 'Review' });
    await review.getByRole('button', { name: 'Approve' }).click({ timeout: 60_000 });
    await expect(review.getByRole('status').filter({ hasText: 'Approved' })).toBeVisible();
    approved.add(waiting.id);
  }
  expect(approved.size).toBe(5);

  progress.step = 'checking the retry and the traces';
  const tickets = await ticketsOf(page, progress);
  const jobs: (GateJob & { readonly title: string })[] = [];
  for (const ticket of tickets) {
    const ofTicket = await jobsOfTicket(page, progress, ticket.id);
    jobs.push(...ofTicket.map((job) => ({ ...job, title: ticket.title })));
  }
  const failed = jobs.filter((job) => job.outcome !== 'succeeded');
  expect(failed.map(({ title, stage, attempt }) => ({ title, stage, attempt }))).toEqual([
    { title: 'Format people’s names', stage: 'build', attempt: 1 },
  ]);
  expect(jobs).toContainEqual(
    expect.objectContaining({
      title: 'Format people’s names',
      stage: 'build',
      attempt: 2,
      outcome: 'succeeded',
    }),
  );
  // A build and a QA job for each ticket, and the retried build.
  expect(jobs).toHaveLength(11);
  const planner = await jobsOfPlanner(page, progress);
  for (const job of [...planner, ...jobs]) {
    const traceId = /\/trace\/([0-9a-f]{32})$/.exec(job.trace_url ?? '')?.[1];
    expect(traceId, `the ${job.stage} job links to its trace`).toBeDefined();
    // Spans are exported in batches, so ask until the runner's are there.
    await expect
      .poll(
        async () => {
          const found = await readTrace(request, String(traceId));
          return found.ok() ? await found.text() : '';
        },
        { timeout: 45_000, intervals: [1_000] },
      )
      .toContain('crewboard-runner');
  }

  progress.step = 'checking main in the runner’s container';
  const folder = `/tmp/gate-${randomUUID()}`;
  await copyRepositoryToRunner(orgId, projectId, folder);
  const repository = `${folder}/${projectId}.git`;
  // Local git only: the repository pushes nowhere.
  expect(await inRunner('git --git-dir="$1" remote', repository)).toBe('');
  const merges = await inRunner(
    'git --git-dir="$1" log --merges --first-parent --format=%s main',
    repository,
  );
  expect(merges.trim().split('\n').sort()).toEqual(
    tickets.map((ticket) => `Merge ticket ${ticket.id}`).sort(),
  );
  const tests = await inRunner(
    'git clone --quiet "$1" "$2/work" && cd "$2/work" && node --test --test-reporter=tap && rm -rf "$2"',
    repository,
    folder,
  );
  expect(tests).toMatch(/# fail 0/);
});
