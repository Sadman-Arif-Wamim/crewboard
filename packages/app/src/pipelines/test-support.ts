// An in-memory pipeline store, for tests of this package. It keeps what the use cases rely on from
// Postgres: every save is a conditional update that throws when nothing matches, and a ticket has
// at most one open review.
import {
  jobWaitMs,
  TicketStatus,
  type JobTimes,
  type OpenReview,
  type OpenStageJob,
  type Review,
  type StageJob,
  type Ticket,
  type TicketEvent,
} from '@crewboard/domain';
import type { ProjectId, ReviewId, RunId, StageJobId, TicketId } from '@crewboard/kernel';
import type { MergeStore, RecordedMerge } from './merge-ports.ts';
import type { PipelineStore, StageJobAttachments } from './ports.ts';

export interface InMemoryPipelines {
  readonly store: PipelineStore;
  readonly mergeStore: MergeStore;
  readonly tickets: Map<TicketId, Ticket>;
  readonly jobs: Map<StageJobId, StageJob>;
  readonly blockerIds: Map<TicketId, readonly TicketId[]>;
  readonly attachments: Map<StageJobId, StageJobAttachments>;
  /** The types of the events appended, in order. */
  readonly events: string[];
  readonly ticketEvents: TicketEvent[];
  readonly merges: Map<RunId, RecordedMerge>;
  /** Repositories another merge holds the lock of. */
  readonly lockedRepositories: Set<ProjectId>;
  readonly reviews: Map<ReviewId, Review>;
}

function isOpen(job: StageJob): job is OpenStageJob {
  return job.status === 'queued' || job.status === 'leased';
}

/** A job here does not keep when it was leased, so an ended one never waited. */
function timesOf(job: StageJob): JobTimes {
  return {
    isQueued: job.status === 'queued',
    queuedAtEpochMs: job.queuedAtEpochMs,
    leasedAtEpochMs: job.queuedAtEpochMs,
    leaseExpiresAtEpochMs: job.status === 'leased' ? job.lease.expiresAtEpochMs : null,
    endedAtEpochMs: null,
  };
}

export function createInMemoryPipelines(): InMemoryPipelines {
  const tickets = new Map<TicketId, Ticket>();
  const jobs = new Map<StageJobId, StageJob>();
  const blockerIds = new Map<TicketId, readonly TicketId[]>();
  const attachments = new Map<StageJobId, StageJobAttachments>();
  const events: string[] = [];
  const ticketEvents: TicketEvent[] = [];
  const merges = new Map<RunId, RecordedMerge>();
  const lockedRepositories = new Set<ProjectId>();
  const reviews = new Map<ReviewId, Review>();
  const all = () => [...jobs.values()];
  const openReviewOf = (ticketId: TicketId) =>
    [...reviews.values()].find(
      (review): review is OpenReview => review.ticketId === ticketId && review.status === 'open',
    );
  /** Replaces a review that was open, as the conditional update in Postgres does. */
  const replaceOpen = (review: Review, eventType: string) => {
    if (reviews.get(review.id)?.status !== 'open') {
      throw new Error('No open review matched the conditional update.');
    }
    reviews.set(review.id, review);
    events.push(eventType);
  };
  return {
    ...{ tickets, jobs, blockerIds, attachments, events, ticketEvents },
    ...{ merges, lockedRepositories, reviews },
    mergeStore: {
      tryLockRepository: (projectId) => Promise.resolve(!lockedRepositories.has(projectId)),
      findMerge: (runId) => Promise.resolve(merges.get(runId)),
      latestChange: (ticketId) =>
        Promise.resolve(
          all()
            .filter((job) => job.subject.kind === 'ticket' && job.subject.ticketId === ticketId)
            .flatMap((job) =>
              job.status === 'completed' &&
              job.result?.outcome === 'succeeded' &&
              job.result.change !== null
                ? [{ runId: job.runId, commit: job.result.change.commit }]
                : [],
            )
            .at(-1),
        ),
      recordMerge: (merge) => {
        if (merges.has(merge.runId)) {
          throw new Error('A run is merged only once.');
        }
        merges.set(merge.runId, merge);
        if (merge.outcome.kind === 'merged') {
          events.push('TicketMerged');
        }
        return Promise.resolve();
      },
    },
    store: {
      lockTicket: (projectId, ticketId) => {
        const ticket = tickets.get(ticketId);
        return Promise.resolve(ticket?.projectId === projectId ? ticket : undefined);
      },
      unfinishedBlockerIds: (ticket) =>
        Promise.resolve(
          (blockerIds.get(ticket.id) ?? []).filter(
            (id) => tickets.get(id)?.status !== TicketStatus.Done,
          ),
        ),
      saveTicket: (decision, from) => {
        if (tickets.get(decision.ticket.id)?.status !== from) {
          throw new Error('No ticket matched the conditional update.');
        }
        tickets.set(decision.ticket.id, decision.ticket);
        ticketEvents.push(...decision.events);
        events.push(...decision.events.map((event) => event.type));
        return Promise.resolve();
      },
      lockLatestJob: (runId, stage) =>
        Promise.resolve(
          all()
            .filter((job) => job.runId === runId && job.stage === stage)
            .toSorted((left, right) => right.attempt - left.attempt)[0],
        ),
      lockOpenJobs: (ticketId) =>
        Promise.resolve(
          all()
            .filter((job) => job.subject.kind === 'ticket' && job.subject.ticketId === ticketId)
            .filter(isOpen),
        ),
      stageWait: (runId, stage, nowEpochMs) => {
        const waits = all()
          .filter((job) => job.runId === runId && job.stage === stage)
          .map((job) => jobWaitMs(timesOf(job), nowEpochMs));
        return Promise.resolve({
          waitedMs: waits.reduce((sum, { waitedMs }) => sum + waitedMs, 0),
          waitingFor: waits.at(-1)?.isWaiting === true ? { engines: null } : null,
        });
      },
      findJob: (id) => Promise.resolve(jobs.get(id)),
      queueJob: (job, event, attached) => {
        jobs.set(job.id, job);
        attachments.set(job.id, attached);
        events.push(event.type);
        return Promise.resolve();
      },
      lockReview: (id) => Promise.resolve(reviews.get(id)),
      lockOpenReview: (ticketId) => Promise.resolve(openReviewOf(ticketId)),
      insertReview: (review, event) => {
        if (reviews.has(review.id) || openReviewOf(review.ticketId) !== undefined) {
          throw new Error('A ticket has at most one open review.');
        }
        reviews.set(review.id, review);
        events.push(event.type);
        return Promise.resolve();
      },
      saveDecision: (review, event) => {
        replaceOpen(review, event.type);
        return Promise.resolve({ eventSeq: events.length });
      },
      saveClosedReview: (review, event) => {
        replaceOpen(review, event.type);
        return Promise.resolve();
      },
      latestEventSeq: () => Promise.resolve(events.length),
      saveAbandoned: (job, event) => {
        const before = jobs.get(job.id);
        if (before === undefined || !isOpen(before)) {
          throw new Error('No stage job matched the conditional update.');
        }
        jobs.set(job.id, job);
        events.push(event.type);
        return Promise.resolve();
      },
    },
  };
}
