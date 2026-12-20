// A planner's run (ADR 0037), in the workspace made for its job: reads the brief and gets the run's
// capability token through the API, then runs the agent on the brief with the board's tools. The
// agent reads the repository and proposes its plan with propose_plan; the runner commits nothing,
// pushes nothing and runs no tests. Whether a plan was proposed is the server's to say: it refuses
// a planner's success without one, and the claim loop then fails the job.
import type { ProgressEntry } from '@crewboard/domain';
import type { AgentJobDeps, AgentJobResult, AgentWorkspace } from './agent-job.ts';
import { plannerPromptFor, runAgent } from './agent-session.ts';
import type { ClaimedJob } from './api.ts';
import { createProgressRecorder } from './progress.ts';
import type { BriefApi } from './run-api.ts';
import { failedRun } from './run-work.ts';

/** How long a planner's turn may take: a pipeline file names no stage for it to read. */
export const plannerTurnTimeoutMs = 30 * 60_000;

export interface PlannerJobDeps extends Omit<AgentJobDeps, 'api'> {
  readonly api: AgentJobDeps['api'] & BriefApi;
}

const stopped: AgentJobResult = { kind: 'stopped' };

export async function runPlannerJob(
  deps: PlannerJobDeps,
  job: ClaimedJob,
  workspace: AgentWorkspace,
  signal: AbortSignal,
): Promise<AgentJobResult> {
  const brief = await deps.api.briefOf(job, signal);
  if (brief.kind !== 'brief') {
    return stopped;
  }
  const capability = await deps.api.capabilityOf(job, signal);
  if (capability.kind !== 'capability') {
    return stopped;
  }
  const progress = createProgressRecorder({
    send: (entries: readonly ProgressEntry[]) => deps.api.sendProgress(job, entries, signal),
    log: deps.log,
  });
  let agent;
  try {
    agent = await runAgent({
      ...deps.agent,
      workspace: workspace.path,
      prompt: plannerPromptFor(brief.brief),
      job: { stage: 'plan', attempt: job.attempt },
      tools: { url: deps.toolsUrl, token: capability.token },
      log: deps.log,
      turnTimeoutMs: plannerTurnTimeoutMs,
      progress,
      signal,
    });
  } finally {
    await progress.close();
  }
  if (agent.kind === 'stopped' || signal.aborted) {
    return stopped;
  }
  if (agent.kind === 'failed') {
    return { kind: 'finished', result: failedRun(agent.reason, agent.message) };
  }
  return {
    kind: 'finished',
    result: { outcome: 'succeeded', change: null, test: { status: 'not_configured' } },
  };
}
