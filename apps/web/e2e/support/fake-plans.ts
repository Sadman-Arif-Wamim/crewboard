import type { Request } from '@playwright/test';

// The fake API's briefs, plans, runs and progress streams (ADR 0037, ADR 0038), kept apart from
// the rest of the fake so each stays readable. Everything here is in the shapes the API sends.

/** A response as `route.fulfill` takes it. */
export interface PlanAnswer {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type FakeBrief = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly project_id: string;
  readonly status: string;
  readonly title: string;
};

export interface FakeProposal {
  readonly id: string;
  readonly number: number;
  readonly run_id: string;
  readonly proposed_at: string;
  readonly tickets: readonly {
    readonly key: string;
    readonly title: string;
    readonly description: string;
    readonly lane: string;
    readonly blocked_by: readonly string[];
  }[];
}

export type FakeRunJob = Readonly<Record<string, unknown>> & { readonly id: string };

export interface FakeRun {
  readonly id: string;
  readonly project_id: string;
  readonly subject:
    | {
        readonly kind: 'ticket';
        readonly ticket_id: string;
        readonly ticket_key: string;
        readonly ticket_title: string;
      }
    | { readonly kind: 'brief'; readonly brief_id: string };
  jobs: FakeRunJob[];
}

export interface FakeProgress {
  readonly seq: number;
  readonly recorded_at: string;
  readonly entry: Readonly<Record<string, unknown>>;
}

export interface FakePlans {
  /** Every project's briefs, oldest first. */
  briefs: FakeBrief[];
  /** Each brief's latest proposal. */
  readonly proposals: Map<string, FakeProposal>;
  /** Each brief's planner run. */
  readonly plannerRuns: Map<string, string>;
  runs: FakeRun[];
  /** Each job's progress, in seq order. */
  readonly progress: Map<string, FakeProgress[]>;
  /** Jobs whose stream ends with `event: done` once every entry is sent. */
  readonly endedJobs: Set<string>;
  /** Each submission and decision as the board sent it, with its Idempotency-Key. */
  readonly sent: {
    readonly path: string;
    readonly body: unknown;
    readonly idempotencyKey: string;
  }[];
}

export function noFakePlans(): FakePlans {
  return {
    briefs: [],
    proposals: new Map(),
    plannerRuns: new Map(),
    runs: [],
    progress: new Map(),
    endedJobs: new Set(),
    sent: [],
  };
}

let briefs = 0;

export function aFakeBrief(
  projectId: string,
  overrides: Readonly<Record<string, unknown>> = {},
): FakeBrief {
  briefs += 1;
  return {
    id: `0193b000-0000-7000-8000-${String(briefs).padStart(12, '0')}`,
    project_id: projectId,
    status: 'planning',
    title: 'Greet people by name',
    text: 'Add a greeting endpoint and show it on the home page.',
    submitted_by: 'user-example-1',
    submitted_at: '2027-01-15T08:00:00.000Z',
    ...overrides,
  };
}

export function aFakeRunJob(overrides: Readonly<Record<string, unknown>> = {}): FakeRunJob {
  return {
    id: '0193c000-0000-7000-8000-000000000001',
    status: 'leased',
    stage: 'build',
    attempt: 1,
    queued_at: '2027-01-15T08:00:00.000Z',
    trace_url: 'http://localhost:16686/trace/4bf92f3577b34da6a3ce929d0e0e4736',
    runner: { id: 'runner-example-1', name: 'example-runner' },
    engine: 'sim',
    contract_version: 1,
    limits: { time_minutes: 60, steps: 300, output_mib: 64 },
    leased_at: '2027-01-15T08:00:05.000Z',
    lease_expires_at: '2099-01-15T08:05:05.000Z',
    ...overrides,
  };
}

/** `count` messages, numbered from 1, the last one `last` when given. */
export function fakeMessages(count: number, last?: string): FakeProgress[] {
  return Array.from({ length: count }, (_, index) => ({
    seq: index + 1,
    recorded_at: '2027-01-15T08:01:00.000Z',
    entry: {
      kind: 'message',
      text: index === count - 1 && last !== undefined ? last : `Step ${String(index + 1)}`,
    },
  }));
}

function problem(status: number, code: string, detail: string): PlanAnswer {
  return {
    status,
    contentType: 'application/problem+json',
    body: JSON.stringify({ type: 'about:blank', title: code, status, detail, code }),
  };
}

function json(status: number, body: unknown, seq: number): PlanAnswer {
  return {
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
    headers: { 'crewboard-event-seq': String(seq) },
  };
}

function bodyOf(request: Request): Readonly<Record<string, unknown>> {
  const body: unknown = request.postDataJSON();
  return typeof body === 'object' && body !== null ? { ...body } : {};
}

const briefsPath = /^\/v1\/orgs\/[^/]+\/projects\/([^/]+)\/briefs$/;
const briefPath = /^\/v1\/orgs\/[^/]+\/projects\/([^/]+)\/briefs\/([^/]+)(?:\/(approve|reject))?$/;
const runPath = /^\/v1\/orgs\/[^/]+\/runs\/([^/]+)$/;
const streamPath = /^\/v1\/orgs\/[^/]+\/runs\/([^/]+)\/jobs\/([^/]+)\/progress\/stream$/;

/** Whether the fake's plans answer this path. */
export function isPlanPath(path: string): boolean {
  return [briefsPath, briefPath, runPath, streamPath].some((pattern) => pattern.test(path));
}

/** How long the browser waits before reconnecting once the fake ends a stream, in ms. */
const streamRetryMs = 200;

/** A job's progress after `Last-Event-ID` or `after`, then `done` once the job has ended. */
function readProgress(plans: FakePlans, request: Request, jobId: string): PlanAnswer {
  const position =
    request.headers()['last-event-id'] ?? new URL(request.url()).searchParams.get('after');
  const after = Number(position ?? '0');
  const frames = (plans.progress.get(jobId) ?? [])
    .filter((record) => record.seq > after)
    .map((record) => `id: ${String(record.seq)}\ndata: ${JSON.stringify(record)}\n\n`);
  const done = plans.endedJobs.has(jobId) ? ['event: done\ndata: {}\n\n'] : [];
  return {
    status: 200,
    contentType: 'text/event-stream',
    body: [`retry: ${String(streamRetryMs)}\n\n`, ...frames, ...done].join(''),
    headers: { 'cache-control': 'no-store' },
  };
}

/** A decision on a brief's plan, refused as the server would. */
function decide(
  plans: FakePlans,
  request: Request,
  brief: FakeBrief,
  action: 'approve' | 'reject',
  seq: number,
): PlanAnswer {
  const body = bodyOf(request);
  const proposal = plans.proposals.get(brief.id);
  if (brief.status !== 'proposed' || proposal === undefined) {
    return problem(409, 'BriefDecided', 'The brief was already decided.');
  }
  if (body['proposal_id'] !== proposal.id) {
    return problem(409, 'ProposalSuperseded', 'The planner proposed again since.');
  }
  const made = proposal.tickets.map((_, index) => ({
    id: `ticket-made-${String(index + 1)}`,
    key: `DEMO-${String(100 + index)}`,
  }));
  const decided: FakeBrief = {
    ...brief,
    status: action === 'approve' ? 'approved' : 'rejected',
    proposal_id: proposal.id,
    decided_by: 'user-example-1',
    decided_at: '2027-01-15T09:00:00.000Z',
    ...(action === 'reject'
      ? { reason: body['reason'] }
      : { ticket_ids: made.map((ticket) => ticket.id), tickets: made }),
  };
  plans.briefs = plans.briefs.map((candidate) => (candidate.id === brief.id ? decided : candidate));
  const ids = action === 'approve' ? made.map((ticket) => ticket.id) : [];
  return json(200, { brief: decided, ticket_ids: ids }, seq);
}

/** Answers a request about briefs or runs, with `seq` as its Crewboard-Event-Seq. */
export function answerPlans(plans: FakePlans, request: Request, seq: number): PlanAnswer {
  const path = new URL(request.url()).pathname;
  const stream = streamPath.exec(path);
  if (stream !== null) {
    return readProgress(plans, request, stream[2] ?? '');
  }
  const run = runPath.exec(path);
  if (run !== null) {
    const found = plans.runs.find((candidate) => candidate.id === run[1]);
    return found === undefined
      ? problem(404, 'RunNotFound', 'The organization has no such run.')
      : json(200, found, seq);
  }
  const list = briefsPath.exec(path);
  if (list !== null) {
    if (request.method() === 'GET') {
      const items = plans.briefs.filter((brief) => brief.project_id === list[1]).toReversed();
      return json(200, { items, next_cursor: null }, seq);
    }
    const body = bodyOf(request);
    plans.sent.push({ path, body, idempotencyKey: request.headers()['idempotency-key'] ?? '' });
    const brief = aFakeBrief(list[1] ?? '', { title: body['title'], text: body['text'] });
    plans.briefs.push(brief);
    return json(201, brief, seq);
  }
  const [, , briefId, action] = briefPath.exec(path) ?? [];
  const brief = plans.briefs.find((candidate) => candidate.id === briefId);
  if (brief === undefined) {
    return problem(404, 'BriefNotFound', 'The project has no such brief.');
  }
  if (action === 'approve' || action === 'reject') {
    plans.sent.push({
      path,
      body: bodyOf(request),
      idempotencyKey: request.headers()['idempotency-key'] ?? '',
    });
    return decide(plans, request, brief, action, seq);
  }
  return json(
    200,
    {
      brief,
      latest_proposal: plans.proposals.get(brief.id) ?? null,
      planner_run_id: plans.plannerRuns.get(brief.id) ?? null,
    },
    seq,
  );
}
