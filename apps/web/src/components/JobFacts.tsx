import type { RunJob } from '../api.ts';
import {
  contractWords,
  engineWords,
  isJobOpen,
  jobWords,
  permissionWords,
  safeTraceUrl,
} from '../run-view.ts';
import { visibleText } from '../review.ts';
import {
  failureWords,
  refusedAddressWords,
  rerunWords,
  setupRun,
  setupWords,
  testRuns,
  testWords,
  usageWords,
} from '../run-outcome.ts';
import { useNow } from './use-live-reads.ts';
import './Runs.css';

/** A job's stage, state, runner, time since its lease and trace link; the time ticks while it runs. */
export function JobFacts({ job }: { readonly job: RunJob }) {
  const now = useNow(isJobOpen(job));
  const words = jobWords(job, now);
  const failure = failureWords(job);
  const usage = usageWords(job);
  const traceUrl = safeTraceUrl(job.trace_url);
  return (
    <dl className="run-facts">
      <dt>Stage</dt>
      <dd>{job.stage}</dd>
      <dt>State</dt>
      <dd>{words.state}</dd>
      {failure === undefined || job.status === 'abandoned' ? null : (
        <>
          <dt>Why it failed</dt>
          <dd>{failure}</dd>
        </>
      )}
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
      <dt>Agent’s time</dt>
      <dd>{usage.time}</dd>
      <dt>Steps</dt>
      <dd>{usage.steps}</dd>
      <dt>Output</dt>
      <dd>{usage.output}</dd>
      <dt>Tokens</dt>
      <dd>{usage.tokens}</dd>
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

/** How the setup command went, and what it was refused; nothing when none ran. */
export function JobSetup({ job }: { readonly job: RunJob }) {
  const setup = setupRun(job);
  if (setup === undefined) {
    return null;
  }
  const refused = refusedAddressWords(setup);
  return (
    <section className="run-section" aria-labelledby="setup-title">
      <h2 id="setup-title" className="run-title">
        Setup
      </h2>
      <p>{setupWords(setup)}</p>
      {refused.length === 0 ? null : (
        <ul className="run-refused">
          {refused.map((words) => (
            <li key={words}>{words}</li>
          ))}
        </ul>
      )}
      {setup.status === 'passed' ? null : setup.output_tail === '' ? (
        <p className="run-none">It printed nothing.</p>
      ) : (
        <pre className="run-output" tabIndex={0} role="region" aria-label="Setup output">
          {visibleText(setup.output_tail)}
        </pre>
      )}
    </section>
  );
}

/** The stage's tests with the end of what they printed; nothing when none ran. */
export function JobTests({ job }: { readonly job: RunJob }) {
  const runs = testRuns(job);
  const rerun = rerunWords(runs);
  if (runs.length === 0) {
    return null;
  }
  return (
    <section className="run-section" aria-labelledby="tests-title">
      <h2 id="tests-title" className="run-title">
        Tests
      </h2>
      {rerun === undefined ? null : <p>{rerun}</p>}
      {runs.map((test, index) => {
        const name = runs.length === 1 ? 'Test output' : index === 0 ? 'First run' : 'Second run';
        return (
          <div key={name} className="run-test">
            <h3 className="run-test-title">
              {name} · {testWords(test)}
            </h3>
            {test.output_tail === '' ? (
              <p className="run-none">It printed nothing.</p>
            ) : (
              <pre className="run-output" tabIndex={0} role="region" aria-label={name}>
                {visibleText(test.output_tail)}
              </pre>
            )}
          </div>
        );
      })}
    </section>
  );
}
