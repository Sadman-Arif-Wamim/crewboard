import { useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useRouteContext } from '@tanstack/react-router';
import { useState } from 'react';
import type { Run } from '../api.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { JobFacts, JobSetup, JobTests } from '../components/JobFacts.tsx';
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
import { runBundleUrl } from '../repository-import.ts';
import { visibleText } from '../review.ts';
import { latestJob, mayHaveWork, prunedProgressNotice, runQuery } from '../run-view.ts';
import '../components/Runs.css';

const workspace = getRouteApi('/_signed-in/_workspace');
const runRoute = getRouteApi('/_signed-in/_workspace/runs/$runId');

/** A run's jobs and its live session: what the agent really reported, as it reports it. */
export function RunPage() {
  const { organization } = workspace.useRouteContext();
  const { runId } = runRoute.useParams();
  const { api } = useRouteContext({ from: '__root__' });
  const options = runQuery(api, organization.id, runId);
  const run = useQuery(options);
  useSignInWhenSignedOut(run.error);
  useLiveSubject(organization.id, { kind: 'run', id: runId }, options, run.data);
  const shortId = runId.slice(-8);

  if (run.isPending) {
    return (
      <>
        <TopBar page={`Run ${shortId}`} />
        <div className="run-page">
          <Skeleton label="Loading the run…" />
        </div>
      </>
    );
  }
  if (run.isError || run.data === null) {
    return (
      <>
        <title>crewboard · Run not found</title>
        <StepHeading className="visually-hidden">Run not found</StepHeading>
        <TopBar page="Run not found" />
        <EmptyState
          icon={<BoardIcon />}
          title={run.isError ? 'The run couldn’t be read' : 'This run doesn’t exist'}
        >
          {run.isError ? 'Reload the page to try again.' : 'It may belong to another organization.'}
        </EmptyState>
      </>
    );
  }
  return <RunDetail organizationId={organization.id} run={run.data.value} shortId={shortId} />;
}

function RunDetail({
  organizationId,
  run,
  shortId,
}: {
  readonly organizationId: string;
  readonly run: Run;
  readonly shortId: string;
}) {
  // Undefined follows the newest attempt, so a retry shows without a click.
  const [chosenJobId, setChosenJobId] = useState<string | undefined>(undefined);
  const job = run.jobs.find((candidate) => candidate.id === chosenJobId) ?? latestJob(run);
  const progress = useJobProgress(
    job === undefined ? undefined : { organizationId, runId: run.id, jobId: job.id },
  );
  const kind = run.subject.kind === 'brief' ? 'Planner run' : 'Run';
  return (
    <>
      <title>{`crewboard · ${kind} ${shortId}`}</title>
      <StepHeading className="visually-hidden">{`${kind} ${shortId}`}</StepHeading>
      <TopBar page={`${kind} ${shortId}`} />
      <div className="run-page">
        <section className="run-section" aria-labelledby="run-title">
          <h2 id="run-title" className="run-title">
            Jobs
          </h2>
          <SubjectLink run={run} />
          {mayHaveWork(run) ? (
            <p>
              <a className="run-link" href={runBundleUrl(organizationId, run.id)} download>
                Download the run’s branch as a git bundle
              </a>
            </p>
          ) : null}
          {run.jobs.length > 1 ? (
            <ul className="run-attempts" aria-label="Attempts">
              {run.jobs.map((candidate) => (
                <li key={candidate.id}>
                  <button
                    type="button"
                    className="run-attempt"
                    aria-pressed={candidate.id === job?.id}
                    onClick={() => {
                      setChosenJobId(
                        candidate.id === latestJob(run)?.id ? undefined : candidate.id,
                      );
                    }}
                  >
                    {`${candidate.stage} · attempt ${String(candidate.attempt)}`}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {job === undefined ? null : <JobFacts job={job} />}
        </section>
        {job === undefined ? null : <JobSetup job={job} />}
        {job === undefined ? null : <JobTests job={job} />}
        <section className="run-section" aria-labelledby="session-title">
          <h2 id="session-title" className="run-title">
            Session
          </h2>
          <p className="run-none">
            What the agent reported, as it wrote it. It is shown as plain text and never run.
          </p>
          <RunProgress
            records={progress.records}
            state={progress.state}
            label="Agent session"
            prunedNotice={prunedProgressNotice(job)}
          />
        </section>
      </div>
    </>
  );
}

function SubjectLink({ run }: { readonly run: Run }) {
  return run.subject.kind === 'brief' ? (
    <p>
      <Link
        className="run-link"
        to="/projects/$projectId/briefs/$briefId"
        params={{ projectId: run.project_id, briefId: run.subject.brief_id }}
      >
        Open the brief
      </Link>
    </p>
  ) : (
    <p>
      <Link
        className="run-link"
        to="/projects/$projectId/tickets/$ticketId"
        params={{ projectId: run.project_id, ticketId: run.subject.ticket_id }}
      >
        {`Open the ticket ${run.subject.ticket_key}: ${visibleText(run.subject.ticket_title)}`}
      </Link>
    </p>
  );
}
