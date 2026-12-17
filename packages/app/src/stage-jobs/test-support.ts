// In-memory stage jobs, for tests of this package and of the server. It keeps what the use cases
// rely on from Postgres: an organization sees only its own jobs, claims take the oldest claimable
// job first, and every save is a conditional update that throws when nothing matches.
import type { LeaseClaim, StageJob } from '@crewboard/domain';
import type { OrgId, StageJobId } from '@crewboard/kernel';
import type { StageJobReader, StageJobStore } from './ports.ts';

export interface InMemoryStageJobs {
  /** The store a runner's write uses, acting for `orgId`. */
  storeFor(orgId: OrgId): StageJobStore;
  /** Reads jobs as each organization sees them. */
  readonly reader: StageJobReader;
  /** Adds a job, as the pipeline will once it creates them. */
  add(job: StageJob): void;
  job(id: StageJobId): StageJob | undefined;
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
        lockNextClaimable: (nowEpochMs) =>
          Promise.resolve(
            [...jobs.values()]
              .filter(
                (job) =>
                  job.orgId === orgId &&
                  (job.status === 'queued' ||
                    (job.status === 'leased' && nowEpochMs >= job.lease.expiresAtEpochMs)),
              )
              .toSorted(
                (left, right) =>
                  left.queuedAtEpochMs - right.queuedAtEpochMs || left.id.localeCompare(right.id),
              )[0],
          ),
        lock: (id) => Promise.resolve(ofOrg(id)),
        saveClaim: (job, previousToken, event) =>
          Promise.resolve(
            save(job, ofOrg(job.id)?.lease.fencingToken === previousToken, event.type),
          ),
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
    },
    add: (job) => {
      jobs.set(job.id, job);
    },
    job: (id) => jobs.get(id),
    get events() {
      return events;
    },
  };
}
