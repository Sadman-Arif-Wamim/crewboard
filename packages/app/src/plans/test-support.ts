// Briefs, proposals and planner jobs in memory, for tests of this package and of the server. It
// keeps what the use cases rely on from the Postgres store: a brief is found only in its own
// organization, a save matches only what was locked, and an approval's tickets, edges and events
// are kept together.
import type { Brief, PlanApproval, PlanProposal, StageJob, TicketKey } from '@crewboard/domain';
import {
  err,
  ok,
  type BriefId,
  type OrgId,
  type ProjectId,
  type StageJobId,
  type TicketId,
} from '@crewboard/kernel';
import { projectNotFound } from '../projects/repository-ports.ts';
import type { StageJobAttachments } from '../pipelines/ports.ts';
import { exampleTicketKey } from '../tickets/test-support.ts';
import { briefNotFound, type BriefReader, type JobBrief, type PlannerStore } from './ports.ts';

/** A ticket as an approval hands it to the store. */
type PlannedTicket = PlanApproval['tickets'][number];

export interface InMemoryBriefs {
  /** The store of the write route's or the workflow's transaction, acting for `orgId`. */
  storeFor(orgId: OrgId): PlannerStore;
  readonly reader: BriefReader;
  /** Adds a project of `orgId`, whose repository is ready unless said otherwise. */
  addProject(orgId: OrgId, projectId: ProjectId, ready?: boolean): void;
  /** Adds a job the reader finds, such as a planner's job a runner claimed. */
  addJob(orgId: OrgId, job: StageJob): void;
  brief(id: BriefId): Brief | undefined;
  proposals(briefId: BriefId): readonly PlanProposal[];
  readonly tickets: ReadonlyMap<TicketId, PlannedTicket>;
  /** Each ticket mapped to the tickets it waits for. */
  readonly edges: ReadonlyMap<TicketId, ReadonlySet<TicketId>>;
  readonly jobs: ReadonlyMap<StageJobId, StageJob>;
  readonly attachments: ReadonlyMap<StageJobId, StageJobAttachments>;
  /** Types of the events appended, in order, as the domain names them. */
  readonly events: readonly string[];
}

export function createInMemoryBriefs(): InMemoryBriefs {
  const projects = new Map<ProjectId, { readonly orgId: OrgId; readonly ready: boolean }>();
  const briefs = new Map<BriefId, { readonly orgId: OrgId; brief: Brief }>();
  const proposals = new Map<BriefId, PlanProposal[]>();
  const tickets = new Map<TicketId, PlannedTicket>();
  /** Numbered in the order they were approved, whatever their project. */
  const keys = new Map<TicketId, TicketKey>();
  const edges = new Map<TicketId, Set<TicketId>>();
  const jobs = new Map<StageJobId, StageJob>();
  const jobOrgs = new Map<StageJobId, OrgId>();
  const attachments = new Map<StageJobId, StageJobAttachments>();
  const events: string[] = [];

  const record = (...types: readonly string[]) => {
    events.push(...types);
    return { eventSeq: events.length };
  };
  const ofOrg = (orgId: OrgId, id: BriefId) => {
    const stored = briefs.get(id);
    return stored?.orgId === orgId ? stored : undefined;
  };
  const replace = (orgId: OrgId, brief: Brief) => {
    const stored = ofOrg(orgId, brief.id);
    if (stored === undefined) {
      throw new Error('No brief matched the conditional update.');
    }
    stored.brief = brief;
  };

  const keysOf = (ticketIds: readonly TicketId[]) =>
    new Map(
      ticketIds.flatMap((id) => {
        const key = keys.get(id);
        return key === undefined ? [] : [[id, key] as const];
      }),
    );
  const madeBy = (brief: Brief) => (brief.status === 'approved' ? brief.ticketIds : []);

  const storeFor = (orgId: OrgId): PlannerStore => ({
    repositoryReady: (projectId) => {
      const project = projects.get(projectId);
      return Promise.resolve(project?.orgId === orgId ? project.ready : undefined);
    },
    insertBrief: (brief, event) => {
      briefs.set(brief.id, { orgId, brief });
      return Promise.resolve(record(event.type));
    },
    lockProject: (projectId) => {
      if (projects.get(projectId)?.orgId !== orgId) {
        return Promise.resolve(err(projectNotFound));
      }
      const ofProject = new Map(
        [...edges].filter(([ticketId]) => tickets.get(ticketId)?.projectId === projectId),
      );
      return Promise.resolve(ok(ofProject));
    },
    lockBrief: (id) => Promise.resolve(ofOrg(orgId, id)?.brief),
    findProposal: (briefId, proposalId) =>
      Promise.resolve(
        (proposals.get(briefId) ?? []).find((proposal) => proposal.id === proposalId),
      ),
    countProposals: (briefId) => Promise.resolve((proposals.get(briefId) ?? []).length),
    saveProposal: (brief, proposal, event) => {
      replace(orgId, brief);
      proposals.set(brief.id, [...(proposals.get(brief.id) ?? []), proposal]);
      record(event.type);
      return Promise.resolve();
    },
    saveApproval: (approval) => {
      replace(orgId, approval.brief);
      for (const ticket of approval.tickets) {
        tickets.set(ticket.id, ticket);
        keys.set(ticket.id, exampleTicketKey(keys.size + 1));
      }
      for (const [ticketId, blockers] of approval.graph) {
        edges.set(ticketId, new Set(blockers));
      }
      return Promise.resolve(
        record(approval.approved.type, ...approval.ticketEvents.map((event) => event.type)),
      );
    },
    saveRejection: (brief, event) => {
      replace(orgId, brief);
      return Promise.resolve(record(event.type));
    },
    saveFailedPlanning: (brief, event) => {
      replace(orgId, brief);
      record(event.type);
      return Promise.resolve();
    },
    ticketKeysOf: (ticketIds) => Promise.resolve(keysOf(ticketIds)),
    latestEventSeq: () => Promise.resolve(events.length),
    lockLatestJob: (runId, stage) =>
      Promise.resolve(
        [...jobs.values()]
          .filter(
            (job) => jobOrgs.get(job.id) === orgId && job.runId === runId && job.stage === stage,
          )
          .toSorted((left, right) => right.attempt - left.attempt)[0],
      ),
    stageWait: () => Promise.resolve({ waitedMs: 0, waitingFor: null }),
    queueJob: (job, event, attached) => {
      jobs.set(job.id, job);
      jobOrgs.set(job.id, orgId);
      attachments.set(job.id, attached);
      record(event.type);
      return Promise.resolve();
    },
    saveAbandoned: (job, event) => {
      jobs.set(job.id, job);
      record(event.type);
      return Promise.resolve();
    },
  });

  const reader: BriefReader = {
    read: (orgId, projectId, briefId) => {
      if (projects.get(projectId)?.orgId !== orgId) {
        return Promise.resolve(err(projectNotFound));
      }
      const brief = ofOrg(orgId, briefId)?.brief;
      if (brief?.projectId !== projectId) {
        return Promise.resolve(err(briefNotFound));
      }
      const latestProposal = (proposals.get(briefId) ?? []).at(-1);
      const plannerRunId = [...jobs.values()]
        .filter(
          (job) =>
            jobOrgs.get(job.id) === orgId &&
            job.subject.kind === 'brief' &&
            job.subject.briefId === briefId,
        )
        .toSorted((left, right) => left.queuedAtEpochMs - right.queuedAtEpochMs)
        .at(-1)?.runId;
      const ticketKeys = keysOf(madeBy(brief));
      return Promise.resolve(
        ok({ brief, ticketKeys, latestProposal, plannerRunId, eventSeq: events.length }),
      );
    },
    list: (orgId, projectId, page) => {
      if (projects.get(projectId)?.orgId !== orgId) {
        return Promise.resolve(err(projectNotFound));
      }
      const newestFirst = [...briefs.values()]
        .filter((entry) => entry.orgId === orgId && entry.brief.projectId === projectId)
        .map(({ brief }) => brief)
        .filter((brief) => page.beforeId === undefined || brief.id < page.beforeId)
        .toSorted((left, right) => (left.id < right.id ? 1 : -1));
      const listed = newestFirst.slice(0, page.limit);
      const ticketKeys = keysOf(listed.flatMap(madeBy));
      return Promise.resolve(ok({ briefs: listed, ticketKeys, eventSeq: events.length }));
    },
    findJobWithBrief: (orgId, jobId) => {
      const job = jobs.get(jobId);
      if (job === undefined || jobOrgs.get(jobId) !== orgId) {
        return Promise.resolve(undefined);
      }
      const brief =
        job.subject.kind === 'brief' ? ofOrg(orgId, job.subject.briefId)?.brief : undefined;
      const jobBrief: JobBrief | undefined =
        brief === undefined ? undefined : { title: brief.title, text: brief.text };
      return Promise.resolve({ job, brief: jobBrief });
    },
  };

  return {
    storeFor,
    reader,
    addProject: (orgId, projectId, ready = true) => {
      projects.set(projectId, { orgId, ready });
    },
    addJob: (orgId, job) => {
      jobs.set(job.id, job);
      jobOrgs.set(job.id, orgId);
    },
    brief: (id) => briefs.get(id)?.brief,
    proposals: (briefId) => proposals.get(briefId) ?? [],
    tickets,
    edges,
    jobs,
    attachments,
    get events() {
      return events;
    },
  };
}
