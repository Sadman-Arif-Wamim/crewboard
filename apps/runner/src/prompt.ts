// An agent's prompt (ADR 0044): the instructions of its role's contract, which the server sent with
// the job, then the ticket or the brief. A person wrote that text, and a report holds the output of
// code an agent wrote, so all of it is untrusted. It goes between tags that carry a random ID made
// for the job: whoever wrote the text could not know it, so the text cannot close its block, and it
// is passed on exactly as written. None of it reaches a command line or a shell.
import { randomBytes } from 'node:crypto';

/** The ticket's text, as the prompt holds it. */
export interface PromptTicket {
  readonly title: string;
  readonly description: string;
  readonly lane: string;
  /** What was said when the work was sent back, and why the last attempt at this build failed. */
  readonly notes: string | null;
}

/** What a planner's agent plans from: a person's brief. */
export interface PromptBrief {
  readonly title: string;
  readonly text: string;
}

/** A new ID for one job's tags: 128 random bits, in hexadecimal. */
export function newMarkerId(): string {
  return randomBytes(16).toString('hex');
}

function block(name: 'ticket' | 'report' | 'brief', id: string, text: string): string {
  return `<${name}-${id}>\n${text}\n</${name}-${id}>`;
}

/** The contract's instructions, naming the job's tags. Filled in before any untrusted text joins. */
function instructionsWith(instructions: string, id: string): string {
  return instructions.replaceAll('{{id}}', id);
}

/** What an agent is told, in the runner's own words, when setup ran before it (ADR 0054). */
const afterSetup =
  'The project’s setup command ran already, and installed the dependencies its lockfile names. No package registry can be reached from here, so do not add, remove or upgrade a dependency. What setup made, such as node_modules, never becomes part of your change, and neither does a file you put into a folder that setup made.';

/** A builder's or a QA agent's prompt. */
export function promptFor(
  instructions: string,
  ticket: PromptTicket,
  id: string = newMarkerId(),
  isSetUp = false,
): string {
  const text = `Title: ${ticket.title}\nLane: ${ticket.lane}\n\n${ticket.description}`;
  return [
    instructionsWith(instructions, id),
    ...(isSetUp ? [afterSetup] : []),
    block('ticket', id, text),
    ...(ticket.notes === null ? [] : [block('report', id, ticket.notes)]),
  ].join('\n\n');
}

/** A planner's prompt (ADR 0037). */
export function plannerPromptFor(
  instructions: string,
  brief: PromptBrief,
  id: string = newMarkerId(),
): string {
  return [
    instructionsWith(instructions, id),
    block('brief', id, `Title: ${brief.title}\n\n${brief.text}`),
  ].join('\n\n');
}
