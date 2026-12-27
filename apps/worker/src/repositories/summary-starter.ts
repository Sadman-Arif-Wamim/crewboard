// Has a project's summary made: when its main changes, and each hour where that failed (ADR 0055).
import type { OutboxConsumer, StaleSummary } from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import type { ProjectId } from '@crewboard/kernel';
import type { Client, WorkflowHandleWithSignaledRunId } from '@temporalio/client';
import type { lookAgain, summarizeProject } from '../workflows/summarize-project.ts';

export interface SummaryStarterDeps {
  readonly client: Client;
  readonly taskQueue: string;
}

/** The signal's name; importing the workflow's module would run workflow code here. */
const lookAgainName: (typeof lookAgain)['name'] = 'lookAgain';

/**
 * Starts the project's workflow, or has the one that runs look at main once more. Starting alone
 * would not do: it would join a run that may have read main already.
 */
export function requestSummary(
  { client, taskQueue }: SummaryStarterDeps,
  { orgId, projectId }: StaleSummary,
): Promise<WorkflowHandleWithSignaledRunId<typeof summarizeProject>> {
  return client.workflow.signalWithStart<typeof summarizeProject>('summarizeProject', {
    taskQueue,
    workflowId: `summary-${projectId}`,
    workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    signal: lookAgainName,
    args: [{ orgId, projectId }],
  });
}

/** The outbox consumer for every event that moves a project's main. A redelivery looks again. */
export function summaryStarter(deps: SummaryStarterDeps): OutboxConsumer {
  return {
    name: 'summary-starter',
    consume: async (transaction, event, signal) => {
      if (event.type !== 'repository.ready' && event.type !== 'ticket.merged') {
        return;
      }
      // Delivery has already upcast and checked the payload; this gives it its type.
      const payload = eventCatalogue[event.type].checkLatest(event.payload);
      if (!payload.ok) {
        throw new Error(payload.error.message);
      }
      const { project_id: projectId } = payload.value;
      await deps.client.withAbortSignal(signal, () =>
        requestSummary(deps, { orgId: transaction.orgId, projectId }),
      );
    },
  };
}

export interface SummarySweepDeps {
  /** One page of the projects whose summary is missing or out of date, after `afterId`. */
  readonly stalePage: (
    afterId: ProjectId | undefined,
    signal: AbortSignal,
  ) => Promise<readonly StaleSummary[]>;
  /** Has one made, and resolves once that has ended. */
  readonly makeOne: (project: StaleSummary, signal: AbortSignal) => Promise<void>;
  /** The longest one project holds up the next; its work goes on meanwhile. Defaults to a minute. */
  readonly waitMs?: number;
}

/**
 * One sweep; returns how many projects it had to ask for. One at a time, so that even a release that
 * makes every summary again leaves the worker room for tickets.
 */
export async function sweepSummaries(deps: SummarySweepDeps, signal: AbortSignal): Promise<number> {
  let asked = 0;
  let afterId: ProjectId | undefined;
  for (;;) {
    const page = await deps.stalePage(afterId, signal);
    for (const project of page) {
      signal.throwIfAborted();
      asked += 1;
      try {
        const wait = AbortSignal.timeout(deps.waitMs ?? 60_000);
        await deps.makeOne(project, AbortSignal.any([signal, wait]));
      } catch {
        // Its activity logs why. One project that fails must not hold up the others.
      }
    }
    afterId = page.at(-1)?.projectId;
    if (afterId === undefined) {
      return asked;
    }
  }
}
