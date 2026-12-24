// The planner (ADR 0048): splits a brief into tickets. The model names the files it wants to read,
// then drafts every ticket in one reply. The reply goes to the board only once this code found
// nothing wrong with it, by the board's own rules; what is wrong goes back to the model. A person
// approves or rejects the plan, and nothing in it is ever more than text.
import { lanes, maxPlanBlockers, parsePlanDraft, planDraftJson } from '@crewboard/domain';
import { err, ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { RunFailure, RunLimits } from '../limits.ts';
import { chooseFiles, withFiles, type ReadingDeps } from './role.ts';

/** The board's only tool for a planner. Every released planner contract gives it. */
export const plannerTools = ['propose_plan'] as const;

/** How many bytes the problems of one plan may take when they go back to the model. */
const maxProblemBytes = 800;

/** What became of a proposal. */
export type Proposed =
  | { readonly kind: 'accepted' }
  /** The board found problems that another plan would not have. */
  | { readonly kind: 'refused'; readonly problems: readonly string[] }
  | { readonly kind: 'failed'; readonly message: string };

export interface PlannerDeps extends ReadingDeps {
  readonly limits: RunLimits;
  readonly say: (text: string) => Promise<void>;
  readonly propose: (plan: Readonly<Record<string, unknown>>) => Promise<Proposed>;
}

function planSchema(maxTickets: number) {
  return z.object({
    tickets: z
      .array(
        z.object({
          key: z.string(),
          title: z.string(),
          description: z.string(),
          // A list for the model's server to hold it to. What is not in it is found below, with
          // whatever else is wrong, so that one retry can fix it all.
          lane: z.string().meta({ enum: [...lanes] }),
          blocked_by: z.array(z.string()),
        }),
      )
      .min(1)
      .max(maxTickets),
  });
}

/** As many of the problems as fit into a note, and how many more there are. */
export function problemsNote(problems: readonly string[]): string {
  const kept: string[] = [];
  let bytes = 0;
  for (const problem of problems) {
    bytes += Buffer.byteLength(problem) + 1;
    if (bytes > maxProblemBytes) {
      break;
    }
    kept.push(problem);
  }
  const more = problems.length - kept.length;
  return ['the plan has problems.', ...kept, ...(more === 0 ? [] : [`And ${String(more)} more.`])]
    .join(' ')
    .trim();
}

export async function runPlanner(deps: PlannerDeps): Promise<Result<void, RunFailure>> {
  const chosen = await chooseFiles(deps, 'to plan the work');
  if (!chosen.ok) {
    return chosen;
  }
  const text = [
    deps.prompt,
    [
      `Split the brief into tickets, at most ${String(deps.limits.tickets)}, and no more than it needs. Each ticket is one small change with its tests, which one programmer can make who sees only that ticket and the project.`,
      `"key" names the ticket within the plan: lowercase letters, digits and hyphens, starting with a letter. "title" is one line. "description" says what to build, with the names of the files. "lane" is one of ${lanes.join(', ')}. "blocked_by" lists the keys of the tickets that must be done first, at most ${String(maxPlanBlockers)}, and is empty if there are none.`,
      'Reply {"tickets": [{"key": "…", "title": "…", "description": "…", "lane": "…", "blocked_by": ["…"]}]}.',
    ].join(' '),
    chosen.value.length === 0 ? 'No file was read.' : 'These are the files you asked to read.',
  ].join('\n\n');
  let proposed: Proposed | undefined;
  const drafted = await deps.asker.ask({
    ...{ name: 'plan_tickets', title: 'Split the brief into tickets' },
    schema: planSchema(deps.limits.tickets),
    text: (await withFiles(deps, text, chosen.value)).text,
    check: async (reply) => {
      const plan = parsePlanDraft(reply);
      if (!plan.ok) {
        return problemsNote(
          plan.error.problems.map(({ path, message }) => `"${path}": ${message}`),
        );
      }
      // In here, since a board that knows a rule this agent does not may still find a problem.
      proposed = await deps.propose(planDraftJson(plan.value));
      return proposed.kind === 'refused' ? problemsNote(proposed.problems) : undefined;
    },
  });
  if (!drafted.ok) {
    return drafted;
  }
  if (proposed?.kind !== 'accepted') {
    const message = proposed?.kind === 'failed' ? proposed.message : 'No plan was proposed.';
    return err({ code: 'BoardFailed', message });
  }
  const count = drafted.value.tickets.length;
  await deps.say(`Proposed a plan of ${count === 1 ? 'one ticket' : `${String(count)} tickets`}.`);
  return ok(undefined);
}
