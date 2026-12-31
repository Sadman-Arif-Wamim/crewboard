import { useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useRouteContext } from '@tanstack/react-router';
import type { BriefPlace, BriefSnapshot } from '../api.ts';
import { ticketsQuery } from '../board.ts';
import { briefSummary, summaryWords } from '../brief-summary.ts';
import { briefQuery, briefStatusWords } from '../briefs.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { PlanDecision, PlanTickets } from '../components/PlanReview.tsx';
import { RunProgress } from '../components/RunProgress.tsx';
import { Skeleton } from '../components/Skeleton.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import { TopBar } from '../components/TopBar.tsx';
import { BoardIcon } from '../components/icons.tsx';
import {
  useJobProgress,
  useLiveSubject,
  useSignInWhenSignedOut,
} from '../components/use-live-reads.ts';
import { useNames } from '../components/use-names.ts';
import { projectsQuery } from '../projects.ts';
import { formatWhen } from '../ticket-detail.ts';
import { visibleText } from '../review.ts';
import { lastFailureWords } from '../run-outcome.ts';
import { latestJob, prunedProgressNotice, runQuery, waitingWords } from '../run-view.ts';
import '../components/Briefs.css';
import '../components/ReviewSection.css';
import '../components/Runs.css';

const workspace = getRouteApi('/_signed-in/_workspace');
const briefRoute = getRouteApi('/_signed-in/_workspace/projects/$projectId/briefs/$briefId');

/** A brief, the planner's live progress while it plans, and its plan to approve or reject. */
export function BriefPage() {
  const { organization } = workspace.useRouteContext();
  const { projectId, briefId } = briefRoute.useParams();
  const { api } = useRouteContext({ from: '__root__' });
  const place: BriefPlace = { organizationId: organization.id, projectId, briefId };
  const options = briefQuery(api, place);
  const brief = useQuery(options);
  const projects = useQuery(projectsQuery(api, organization.id));
  const projectName = projects.data?.find((project) => project.id === projectId)?.name;
  useSignInWhenSignedOut(brief.error);
  useLiveSubject(organization.id, { kind: 'brief', id: briefId }, options, brief.data);

  if (brief.isPending) {
    return (
      <>
        <TopBar project={projectName} page="Brief" />
        <div className="run-page">
          <Skeleton label="Loading the brief…" />
        </div>
      </>
    );
  }
  if (brief.isError || brief.data === null) {
    return (
      <>
        <title>crewboard · Brief not found</title>
        <StepHeading className="visually-hidden">Brief not found</StepHeading>
        <TopBar project={projectName} page="Brief not found" />
        <EmptyState
          icon={<BoardIcon />}
          title={brief.isError ? 'The brief couldn’t be read' : 'This brief doesn’t exist'}
        >
          {brief.isError ? 'Reload the page to try again.' : 'It may belong to another project.'}
        </EmptyState>
      </>
    );
  }
  return <BriefDetail place={place} snapshot={brief.data.value} projectName={projectName} />;
}

function BriefDetail({
  place,
  snapshot,
  projectName,
}: {
  readonly place: BriefPlace;
  readonly snapshot: BriefSnapshot;
  readonly projectName: string | undefined;
}) {
  const { brief, latest_proposal: proposal, planner_run_id: plannerRunId } = snapshot;
  const { api } = useRouteContext({ from: '__root__' });
  // No live feed runs on this page, so each visit reads the tickets again.
  const tickets = useQuery({
    ...ticketsQuery(api, place.organizationId, place.projectId),
    enabled: brief.status === 'approved',
    refetchOnMount: 'always',
  });
  const summary = briefSummary(brief, tickets.data ?? []);
  const decision =
    brief.status === 'approved' || brief.status === 'rejected'
      ? { by: brief.decided_by, at: brief.decided_at }
      : undefined;
  const nameOf = useNames([brief.submitted_by, ...(decision === undefined ? [] : [decision.by])]);
  return (
    <>
      <title>{`crewboard · ${brief.title}`}</title>
      <StepHeading key={brief.id} className="visually-hidden">
        {`Brief: ${brief.title}`}
      </StepHeading>
      <TopBar project={projectName} page="Brief" />
      <div className="run-page">
        <section className="run-section" aria-labelledby="brief-title">
          <p>
            <Link
              className="run-link"
              to="/projects/$projectId"
              params={{ projectId: place.projectId }}
            >
              Back to the board
            </Link>
          </p>
          <h2 id="brief-title" className="run-title">
            {brief.title}
          </h2>
          <p className={`briefs-status briefs-status-${brief.status}`}>{briefStatusWords(brief)}</p>
          {summary === undefined ? null : <p className="briefs-summary">{summaryWords(summary)}</p>}
          <p className="run-none">
            Submitted by {nameOf(brief.submitted_by, 'in a sentence')} ·{' '}
            <time dateTime={brief.submitted_at}>{formatWhen(brief.submitted_at)}</time>
          </p>
          {decision === undefined ? null : (
            <p className="run-none">
              {brief.status === 'approved' ? 'Approved' : 'Rejected'} by{' '}
              {nameOf(decision.by, 'in a sentence')} ·{' '}
              <time dateTime={decision.at}>{formatWhen(decision.at)}</time>
            </p>
          )}
          <p className="brief-text">{visibleText(brief.text)}</p>
          {brief.status === 'rejected' ? (
            <p className="brief-reason">Rejected because: {visibleText(brief.reason)}</p>
          ) : null}
          {brief.status === 'planning_failed' ? (
            <p className="review-error">
              Planning ended without a plan. Submit a new brief to try again.
            </p>
          ) : null}
        </section>
        {plannerRunId === null ? (
          brief.status === 'planning' ? (
            <section className="run-section" aria-labelledby="planner-title">
              <h2 id="planner-title" className="run-title">
                Planner
              </h2>
              <p className="run-none">Waiting for the planner to start.</p>
            </section>
          ) : null
        ) : (
          <PlannerSection organizationId={place.organizationId} runId={plannerRunId} />
        )}
        {proposal === null ? null : (
          <section className="run-section" aria-labelledby="plan-title">
            <h2 id="plan-title" className="run-title">
              {`Plan ${String(proposal.number)}`}
            </h2>
            <p className="run-none">
              Written by the planner. Read it before deciding: approving creates exactly these
              tickets.
            </p>
            <PlanTickets brief={brief} proposal={proposal} />
            <PlanDecision place={place} brief={brief} proposal={proposal} />
          </section>
        )}
      </div>
    </>
  );
}

/** The planner run's newest attempt, live, with a link to the whole run. */
function PlannerSection({
  organizationId,
  runId,
}: {
  readonly organizationId: string;
  readonly runId: string;
}) {
  const { api } = useRouteContext({ from: '__root__' });
  const options = runQuery(api, organizationId, runId);
  const run = useQuery(options);
  useLiveSubject(organizationId, { kind: 'run', id: runId }, options, run.data);
  const job = run.data === undefined || run.data === null ? undefined : latestJob(run.data.value);
  const failure =
    run.data === undefined || run.data === null ? undefined : lastFailureWords(run.data.value);
  const progress = useJobProgress(
    job === undefined ? undefined : { organizationId, runId, jobId: job.id },
  );
  return (
    <section className="run-section" aria-labelledby="planner-title">
      <h2 id="planner-title" className="run-title">
        Planner
      </h2>
      <p>
        <Link className="run-link" to="/runs/$runId" params={{ runId }}>
          Open the planner run
        </Link>
      </p>
      {failure === undefined ? null : <p className="brief-reason">{failure}</p>}
      {job?.status === 'queued' ? <p>{waitingWords(job.waiting_for)}.</p> : null}
      <RunProgress
        records={progress.records}
        state={progress.state}
        label="Planner session"
        prunedNotice={prunedProgressNotice(job)}
      />
    </section>
  );
}
