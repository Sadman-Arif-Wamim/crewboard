// In-memory stage jobs, for tests of this package and of the server. It keeps what the use cases
// rely on from Postgres: an organization sees only its own jobs, claims look at the oldest due
// job first, and every save is a conditional update that throws when nothing matches.
import {
  defaultRoleLimits,
  defaultAgentProfile,
  parseLane,
  progressEntryBytes,
  parseTicketDescription,
  parseTicketTitle,
  type AgentProfile,
  type CommitId,
  type LeaseClaim,
  type ProgressEntry,
  type RunnerReport,
  type StageJob,
} from '@crewboard/domain';
import type { OrgId, RunnerId, StageJobId } from '@crewboard/kernel';
import type {
  JobTicket,
  ProgressStore,
  RunBranches,
  RunBranchImport,
  StageJobReader,
  StageJobStore,
} from './ports.ts';
import { exampleTicketKey } from '../tickets/test-support.ts';

function parsedOrThrow<T>(
  result: { readonly ok: true; readonly value: T } | { readonly ok: false },
): T {
  if (!result.ok) {
    throw new Error('An example ticket field does not parse.');
  }
  return result.value;
}

/** The ticket every job added without one gets: its description names a simulated agent's script. */
export const exampleJobTicket: JobTicket = {
  key: exampleTicketKey(),
  title: parsedOrThrow(parseTicketTitle('Add a greeting')),
  description: parsedOrThrow(parseTicketDescription('script: add-greeting')),
  acceptanceCriteria: [],
  lane: parsedOrThrow(parseLane('backend')),
  notes: null,
};

export interface InMemoryStageJobs {
  /** The store a runner's write uses, acting for `orgId`. */
  storeFor(orgId: OrgId): StageJobStore;
  /** Reads jobs as each organization sees them. */
  readonly reader: StageJobReader;
  /** The progress store a runner's write uses. */
  progressFor(orgId: OrgId): ProgressStore;
  /** The job's progress entries, in order. */
  progressOf(id: StageJobId): readonly ProgressEntry[];
  /** Adds a job, as the pipeline will once it creates them, with its ticket's text. */
  add(job: StageJob, ticket?: JobTicket): void;
  job(id: StageJobId): StageJob | undefined;
  /** Sets the organization's agent profile, with the default limits unless given. */
  setProfile(
    orgId: OrgId,
    profile: Omit<AgentProfile, 'limits'> & Partial<Pick<AgentProfile, 'limits'>>,
  ): void;
  /** What the runner reported with its last claim. */
  reportOf(id: RunnerId): RunnerReport | undefined;
  /** Records that the planner's run of the job proposed a plan. */
  propose(id: StageJobId): void;
  /** Types of the events appended, in order. */
  readonly events: readonly string[];
}

function holds(job: StageJob | undefined, claim: LeaseClaim, nowEpochMs: number): boolean {
  return (
    job?.status === 'leased' &&
    job.lease.holder === claim.holder &&
    job.lease.fencingToken === claim.fencingToken &&
    nowEpochMs < job.lease.expiresAtEpochMs
  );
}

export function createInMemoryStageJobs(): InMemoryStageJobs {
  const jobs = new Map<StageJobId, StageJob>();
  const tickets = new Map<StageJobId, JobTicket>();
  const progress = new Map<StageJobId, ProgressEntry[]>();
  const proposedBy = new Set<StageJobId>();
  const profiles = new Map<OrgId, AgentProfile>();
  const reports = new Map<RunnerId, RunnerReport>();
  const events: string[] = [];

  const save = (job: StageJob, matches: boolean, eventType?: string) => {
    if (!matches) {
      throw new Error('No stage job matched the conditional update.');
    }
    jobs.set(job.id, job);
    if (eventType === undefined) {
      return { eventSeq: events.length };
    }
    events.push(eventType);
    return { eventSeq: events.length };
  };

  return {
    storeFor: (orgId) => {
      const ofOrg = (id: StageJobId) => {
        const job = jobs.get(id);
        return job?.orgId === orgId ? job : undefined;
      };
      return {
        recordReport: (runnerId, report) => {
          reports.set(runnerId, report);
          return Promise.resolve();
        },
        agentProfile: () => Promise.resolve(profiles.get(orgId) ?? defaultAgentProfile),
        lockNextDue: (nowEpochMs, roles) =>
          Promise.resolve(
            [...jobs.values()]
              .filter(
                (job) =>
                  job.orgId === orgId &&
                  ((job.status === 'queued' && roles.includes(job.role)) ||
                    (job.status === 'leased' && nowEpochMs >= job.lease.expiresAtEpochMs)),
              )
              .toSorted(
                (left, right) =>
                  left.queuedAtEpochMs - right.queuedAtEpochMs || left.id.localeCompare(right.id),
              )[0],
          ),
        lock: (id) => Promise.resolve(ofOrg(id)),
        testsPassedOnBase: (job) =>
          Promise.resolve(
            [...jobs.values()].some(
              (built) =>
                built.orgId === orgId &&
                built.runId === job.baseRunId &&
                built.status === 'completed' &&
                built.result?.change?.commit === job.baseCommit &&
                built.result.test?.status === 'passed',
            ),
          ),
        hasProposal: (id) => Promise.resolve(proposedBy.has(id)),
        saveClaim: (job, previousToken, event) =>
          Promise.resolve(
            save(
              job,
              ofOrg(job.id)?.status === 'queued' &&
                ofOrg(job.id)?.lease.fencingToken === previousToken,
              event.type,
            ),
          ),
        saveAbandoned: (job, event) => {
          const before = ofOrg(job.id);
          save(
            job,
            (before?.status === 'queued' || before?.status === 'leased') &&
              before.lease.fencingToken === job.lease.fencingToken,
            event.type,
          );
          return Promise.resolve();
        },
        saveRenewal: (job, claim, nowEpochMs) => {
          save(job, holds(ofOrg(job.id), claim, nowEpochMs));
          return Promise.resolve();
        },
        saveRelease: (job, claim, nowEpochMs, event) =>
          Promise.resolve(save(job, holds(ofOrg(job.id), claim, nowEpochMs), event.type)),
        saveCompletion: (job, claim, nowEpochMs, event) =>
          Promise.resolve(save(job, holds(ofOrg(job.id), claim, nowEpochMs), event.type)),
      };
    },
    reader: {
      findJob: (orgId, id) => {
        const job = jobs.get(id);
        return Promise.resolve(job?.orgId === orgId ? job : undefined);
      },
      findJobWithTicket: (orgId, id) => {
        const job = jobs.get(id);
        if (job?.orgId !== orgId) {
          return Promise.resolve(undefined);
        }
        const ticket =
          job.subject.kind === 'ticket' ? (tickets.get(id) ?? exampleJobTicket) : undefined;
        return Promise.resolve({ job, ticket });
      },
    },
    progressFor: (orgId) => ({
      totals: (job) => {
        if (job.orgId !== orgId) {
          throw new Error('A progress store read another organization’s job.');
        }
        const entries = progress.get(job.id) ?? [];
        return Promise.resolve({
          entries: entries.length,
          bytes: entries.reduce((sum, entry) => sum + progressEntryBytes(entry), 0),
        });
      },
      append: (job, entries) => {
        progress.set(job.id, [...(progress.get(job.id) ?? []), ...entries]);
        return Promise.resolve();
      },
    }),
    progressOf: (id) => progress.get(id) ?? [],
    add: (job, ticket) => {
      jobs.set(job.id, job);
      if (ticket !== undefined) {
        tickets.set(job.id, ticket);
      }
    },
    job: (id) => jobs.get(id),
    setProfile: (orgId, profile) => {
      profiles.set(orgId, { limits: defaultRoleLimits, ...profile });
    },
    reportOf: (id) => reports.get(id),
    propose: (id) => {
      proposedBy.add(id);
    },
    get events() {
      return events;
    },
  };
}

/** Run branches as a map from job to tip, with what the next import answers. */
export interface InMemoryRunBranches {
  readonly branches: RunBranches;
  /** Points a job's branch at a commit, as a successful import would. */
  setTip(jobId: StageJobId, commit: CommitId): void;
  /** What the next import answers; it imports `commit` when `imported`. */
  next: RunBranchImport;
  /** The bundle paths imported, in order. */
  readonly imported: readonly string[];
}

export function createInMemoryRunBranches(): InMemoryRunBranches {
  const tips = new Map<StageJobId, CommitId>();
  const imported: string[] = [];
  const fake: InMemoryRunBranches = {
    next: { kind: 'busy' },
    imported,
    setTip: (jobId, commit) => {
      tips.set(jobId, commit);
    },
    branches: {
      tipOf: (job) => Promise.resolve(tips.get(job.id)),
      importBundle: (job, bundlePath) => {
        imported.push(bundlePath);
        if (fake.next.kind === 'imported') {
          tips.set(job.id, fake.next.commit);
        }
        return Promise.resolve(fake.next);
      },
    },
  };
  return fake;
}
