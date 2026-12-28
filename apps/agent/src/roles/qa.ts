// The QA role (ADR 0048): reads the files a ticket's work changed, and has the model say what does
// not do what the ticket asks. What it wants corrected is written as a builder's steps are. The
// model's word that nothing is wrong decides nothing: the runner runs the tests either way, a person
// reviews the work, and what this run says of itself is how much it was shown.
import { err, ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { RunFailure } from '../limits.ts';
import { chooseFiles, withFiles, type TicketDeps } from './role.ts';
import { stepSchema, stepsProblem, summaryProblem, writeSteps } from './steps.ts';

export interface QaDeps extends TicketDeps {
  /** The files the work changed, as the runner tells it; undefined if it does not. */
  readonly changed: { readonly names: readonly string[]; readonly total: number } | undefined;
}

export async function runQa(deps: QaDeps): Promise<Result<void, RunFailure>> {
  const { asker, workspace, limits, changed } = deps;
  let names: readonly string[];
  if (changed === undefined) {
    const chosen = await chooseFiles(deps, 'to check the work');
    if (!chosen.ok) {
      return chosen;
    }
    names = chosen.value;
  } else {
    // Only what is a file of the workspace's own: the names are the work's, and not to be trusted.
    // Each one read is a step, and the other half of them is for the check and its corrections.
    names = (await workspace.admit(changed.names)).slice(0, Math.floor(limits.calls / 2));
  }
  const text = [
    deps.prompt,
    `Check the work against the ticket. Look for what the ticket asks and the files do not do, and for mistakes. Do not ask for changes of style, or for anything the ticket does not ask. If you find nothing, the verdict is "nothing_found" and "corrections" is empty. Otherwise it is "corrections", and each correction writes one file, new or existing, and no two write the same one; at most ${String(limits.steps)}. Files cannot be deleted or renamed. Say in "change" what the correction does to the file, and in "summary" what you found, in a sentence or two. Reply {"verdict": "…", "summary": "…", "corrections": [{"path": "…", "change": "…"}]}.`,
    changed === undefined
      ? 'These are the files you asked to read.'
      : `Files that the work changed: ${String(changed.total)}. These are the ones that can be shown, as they are now.`,
  ].join('\n\n');
  const question = await withFiles(deps, text, names);
  const { shown } = question;
  if (shown.length === 0) {
    // Nothing to judge by. Passing here would look like a check that found nothing wrong.
    return err({
      code: 'WorkspaceFailed',
      message:
        'None of the files to check could be shown to the model, so the work was not checked.',
    });
  }
  const checked = await asker.ask({
    ...{ name: 'check_work', title: 'Check the work', text: question.text },
    schema: z.object({
      verdict: z.enum(['nothing_found', 'corrections']),
      summary: z.string(),
      corrections: z.array(stepSchema).max(limits.steps),
    }),
    check: async ({ verdict, summary, corrections }) => {
      if ((verdict === 'nothing_found') !== (corrections.length === 0)) {
        return 'the verdict and "corrections" do not agree. It is "nothing_found" only when there are no corrections.';
      }
      return summaryProblem(summary) ?? (await stepsProblem(workspace, 'corrections', corrections));
    },
  });
  if (!checked.ok) {
    return checked;
  }
  const { verdict, summary, corrections } = checked.value;
  // This code's own words, so that a reviewer can tell how much the check looked at.
  const scope =
    changed === undefined
      ? `Files shown to the model, of its own choice: ${String(shown.length)}.`
      : `Changed files shown to the model: ${String(shown.length)} of ${String(changed.total)}.`;
  await deps.callTool('post_progress', {
    text:
      verdict === 'nothing_found'
        ? `${scope} It found nothing to correct, which is no proof that nothing is wrong.`
        : `${scope} Files it wants corrected: ${String(corrections.length)}.`,
  });
  if (verdict === 'nothing_found') {
    await deps.say(summary);
    return ok(undefined);
  }
  return writeSteps(deps, { summary, steps: corrections }, shown);
}
