// Keeps a project's summary up with its main (ADR 0055). Deterministic, like every workflow
// (ADR 0004). At most one runs per project. Whatever changes main signals it, so a change that comes
// while it works makes it look once more.
import { OrgId, ProjectId, type Result } from '@crewboard/kernel';
import {
  ApplicationFailure,
  continueAsNew,
  defineSignal,
  isCancellation,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type { SummaryActivities } from '../activities/summary-activities.ts';

/** What the workflow is started with: plain JSON, parsed here. */
export interface SummarizeProjectInput {
  readonly orgId: string;
  readonly projectId: string;
}

/** Main may have moved, so look at it again. */
export const lookAgain = defineSignal('lookAgain');

// Reading has a limit of its own, in git; this one also covers waiting for the worker's other
// summaries. After the last try the hourly sweep starts the workflow again.
const { updateSummary } = proxyActivities<SummaryActivities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '1 minute',
  retry: {
    initialInterval: '5 seconds',
    backoffCoefficient: 3,
    maximumInterval: '5 minutes',
    maximumAttempts: 5,
  },
});

function parsed<T>(result: Result<T, { readonly code: string; readonly message: string }>): T {
  if (!result.ok) {
    throw ApplicationFailure.nonRetryable(result.error.message, result.error.code);
  }
  return result.value;
}

export async function summarizeProject(input: SummarizeProjectInput): Promise<void> {
  // An object, since the handler changes it while the loop awaits.
  const asked = { again: false };
  setHandler(lookAgain, () => {
    asked.again = true;
  });
  const request = {
    orgId: parsed(OrgId.parse(input.orgId)),
    projectId: parsed(ProjectId.parse(input.projectId)),
  };
  const isAskedAgain = () => asked.again;
  do {
    // Cleared before main is read: a signal from here on may be about a change this look misses.
    asked.again = false;
    try {
      await updateSummary(request);
    } catch (error) {
      if (isCancellation(error) || !isAskedAgain()) {
        throw error;
      }
    }
    if (isAskedAgain() && workflowInfo().continueAsNewSuggested) {
      // The next run looks at main first of all, so it needs no signal.
      await continueAsNew<typeof summarizeProject>(input);
    }
  } while (isAskedAgain());
}
