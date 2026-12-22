import type { RunJob } from '../api.ts';
import {
  contractWords,
  engineWords,
  isJobOpen,
  jobWords,
  permissionWords,
  safeTraceUrl,
} from '../run-view.ts';
import { useNow } from './use-live-reads.ts';
import './Runs.css';

/** A job's stage, state, runner, time since its lease and trace link; the time ticks while it runs. */
export function JobFacts({ job }: { readonly job: RunJob }) {
  const now = useNow(isJobOpen(job));
  const words = jobWords(job, now);
  const traceUrl = safeTraceUrl(job.trace_url);
  return (
    <dl className="run-facts">
      <dt>Stage</dt>
      <dd>{job.stage}</dd>
      <dt>State</dt>
      <dd>{words.state}</dd>
      <dt>Runner</dt>
      <dd>{words.holder}</dd>
      <dt>Engine</dt>
      <dd>{engineWords(job)}</dd>
      <dt>Contract</dt>
      <dd>{contractWords(job)}</dd>
      <dt>Requests</dt>
      <dd>{permissionWords(job)}</dd>
      <dt>Elapsed</dt>
      <dd>{words.elapsed ?? 'Not started'}</dd>
      <dt>Trace</dt>
      <dd>
        {traceUrl === undefined ? (
          'No trace viewer is set up.'
        ) : (
          <a className="run-link" href={traceUrl} target="_blank" rel="noopener noreferrer">
            Open the trace<span className="visually-hidden"> (opens in a new tab)</span>
          </a>
        )}
      </dd>
    </dl>
  );
}
