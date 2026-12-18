// A plan a planner proposes for a brief: draft tickets that refer to each other by keys, with the
// edges between them (ADR 0037). A plan comes from an agent, so it is untrusted input: it is
// measured before anything else, then checked whole, and every problem is reported at once so the
// agent can fix them all in its next proposal. Titles and descriptions are only ever text.
import { err, ok, type Brand, type DomainError, type Result } from '@crewboard/kernel';
import {
  lanes,
  parseLane,
  parseTicketDescription,
  parseTicketTitle,
  type Lane,
  type TicketDescription,
  type TicketTitle,
} from '../ticket/fields.ts';

/** The most tickets one plan may hold. */
export const maxPlanTickets = 50;
/** The most tickets one draft may wait for. */
export const maxPlanBlockers = 10;
/** The largest plan, as UTF-8 JSON, in bytes. */
export const maxPlanBytes = 256 * 1024;

/** How a draft ticket is named within its plan, such as `api-schema`. */
export type PlanKey = Brand<string, 'PlanKey'>;

/** One ticket a plan proposes, waiting for the drafts its `blockedBy` keys name. */
export interface TicketDraft {
  readonly key: PlanKey;
  readonly title: TicketTitle;
  readonly description: TicketDescription;
  readonly lane: Lane;
  readonly blockedBy: readonly PlanKey[];
}

/**
 * A plan that passed every check: unique keys, edges between its own drafts only and no cycle.
 * Only `parsePlanDraft` makes one.
 */
export type PlanDraft = Brand<{ readonly tickets: readonly TicketDraft[] }, 'PlanDraft'>;

/** What can be wrong with a plan, as stable names an agent can act on. */
export const planProblemCodes = [
  'plan_too_large',
  'too_many_tickets',
  'too_many_blockers',
  'invalid_shape',
  'no_tickets',
  'invalid_key',
  'duplicate_key',
  'invalid_title',
  'invalid_description',
  'unknown_lane',
  'unknown_key',
  'self_dependency',
  'duplicate_blocker',
  'cycle',
] as const;
export type PlanProblemCode = (typeof planProblemCodes)[number];

/** One thing wrong with a plan, at `path`, such as `tickets[3].key`. */
export interface PlanProblem {
  readonly path: string;
  readonly code: PlanProblemCode;
  readonly message: string;
}

/** The plan cannot be accepted; `problems` lists every reason, in the order of the plan. */
export interface InvalidPlan extends DomainError<'InvalidPlan'> {
  readonly problems: readonly PlanProblem[];
}

const keyPattern = /^[a-z][a-z0-9-]{0,31}$/;
/** Characters that reorder the text around them, so a title could show other words than it holds. */
const bidiControl = /[\u202A-\u202E\u2066-\u2069]/u;
const ticketFields = new Set(['key', 'title', 'description', 'lane', 'blocked_by']);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKey(value: unknown): value is PlanKey {
  return typeof value === 'string' && keyPattern.test(value);
}

function problem(path: string, code: PlanProblemCode, message: string): PlanProblem {
  return { path, code, message };
}

/** The length of `text` in UTF-8, in bytes. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** The hard limits, checked before the plan is walked: a plan past them gets only these problems. */
function limitProblems(plan: Readonly<Record<string, unknown>>): PlanProblem[] {
  const problems: PlanProblem[] = [];
  // A plan arrives as parsed JSON, so it always serializes.
  if (utf8Length(JSON.stringify(plan)) > maxPlanBytes) {
    problems.push(
      problem(
        'plan',
        'plan_too_large',
        `A plan is at most ${String(maxPlanBytes)} bytes of JSON. Propose fewer or shorter tickets.`,
      ),
    );
  }
  const { tickets } = plan;
  if (!Array.isArray(tickets)) {
    return problems;
  }
  if (tickets.length > maxPlanTickets) {
    problems.push(
      problem(
        'tickets',
        'too_many_tickets',
        `A plan holds at most ${String(maxPlanTickets)} tickets.`,
      ),
    );
    return problems;
  }
  tickets.forEach((ticket: unknown, index) => {
    if (
      isRecord(ticket) &&
      Array.isArray(ticket['blocked_by']) &&
      ticket['blocked_by'].length > maxPlanBlockers
    ) {
      problems.push(
        problem(
          `tickets[${String(index)}].blocked_by`,
          'too_many_blockers',
          `A ticket waits for at most ${String(maxPlanBlockers)} others.`,
        ),
      );
    }
  });
  return problems;
}

/** A draft as far as it parsed: each field is undefined where it did not. */
interface PartialDraft {
  readonly key: PlanKey | undefined;
  readonly title: TicketTitle | undefined;
  readonly description: TicketDescription | undefined;
  readonly lane: Lane | undefined;
  readonly blockedBy: readonly unknown[];
}

function parseTitle(input: unknown, path: string, problems: PlanProblem[]) {
  const title = typeof input === 'string' ? parseTicketTitle(input) : undefined;
  if (title?.ok !== true || bidiControl.test(title.value)) {
    problems.push(
      problem(
        path,
        'invalid_title',
        'A title is 1 to 200 characters of text, without control or bidirectional characters.',
      ),
    );
    return undefined;
  }
  return title.value;
}

function parseDraft(input: unknown, index: number, problems: PlanProblem[]): PartialDraft {
  const path = `tickets[${String(index)}]`;
  if (!isRecord(input)) {
    problems.push(problem(path, 'invalid_shape', 'Each ticket is an object.'));
    return {
      key: undefined,
      title: undefined,
      description: undefined,
      lane: undefined,
      blockedBy: [],
    };
  }
  if (Object.keys(input).some((field) => !ticketFields.has(field))) {
    problems.push(
      problem(
        path,
        'invalid_shape',
        'A ticket has only key, title, description, lane and blocked_by.',
      ),
    );
  }
  const key = isKey(input['key']) ? input['key'] : undefined;
  if (key === undefined) {
    problems.push(
      problem(
        `${path}.key`,
        'invalid_key',
        'A key is 1 to 32 lowercase letters, digits and hyphens, starting with a letter.',
      ),
    );
  }
  const title = parseTitle(input['title'], `${path}.title`, problems);
  const rawDescription = input['description'] ?? '';
  const description =
    typeof rawDescription === 'string' ? parseTicketDescription(rawDescription) : undefined;
  if (description?.ok !== true) {
    problems.push(
      problem(
        `${path}.description`,
        'invalid_description',
        'A description is at most 10,000 characters of text; tabs and line breaks are kept.',
      ),
    );
  }
  const lane = typeof input['lane'] === 'string' ? parseLane(input['lane']) : undefined;
  if (lane?.ok !== true) {
    problems.push(
      problem(`${path}.lane`, 'unknown_lane', `A lane is one of: ${lanes.join(', ')}.`),
    );
  }
  const blockedBy = input['blocked_by'] ?? [];
  if (!Array.isArray(blockedBy)) {
    problems.push(problem(`${path}.blocked_by`, 'invalid_shape', 'blocked_by is a list of keys.'));
  }
  return {
    key,
    title,
    description: description?.ok === true ? description.value : undefined,
    lane: lane?.ok === true ? lane.value : undefined,
    blockedBy: Array.isArray(blockedBy) ? (blockedBy as readonly unknown[]) : [],
  };
}

/** The blockers of one draft that name another draft of the plan, once each. */
function parseBlockers(
  draft: PartialDraft,
  index: number,
  keys: ReadonlySet<PlanKey>,
  problems: PlanProblem[],
): PlanKey[] {
  const seen = new Set<PlanKey>();
  const blockers: PlanKey[] = [];
  draft.blockedBy.forEach((blocker, position) => {
    const path = `tickets[${String(index)}].blocked_by[${String(position)}]`;
    if (!isKey(blocker)) {
      problems.push(problem(path, 'invalid_key', 'Each blocker is the key of a ticket.'));
    } else if (blocker === draft.key) {
      problems.push(problem(path, 'self_dependency', `Ticket ${blocker} cannot wait for itself.`));
    } else if (seen.has(blocker)) {
      problems.push(
        problem(path, 'duplicate_blocker', `Ticket ${blocker} is listed more than once.`),
      );
    } else if (!keys.has(blocker)) {
      problems.push(problem(path, 'unknown_key', `No ticket in the plan has the key ${blocker}.`));
    } else {
      seen.add(blocker);
      blockers.push(blocker);
    }
  });
  return blockers;
}

interface Frame {
  readonly key: PlanKey;
  readonly next: Iterator<PlanKey>;
}

/**
 * The groups of keys that wait for each other in a cycle: the strongly connected components with
 * more than one key (Tarjan's algorithm, iterative, so a long chain cannot overflow the stack).
 * Each group lists its keys in the order of the plan; groups come in the order of their first key.
 */
export function findPlanCycles(
  order: readonly PlanKey[],
  edges: ReadonlyMap<PlanKey, readonly PlanKey[]>,
): PlanKey[][] {
  const indexOf = new Map<PlanKey, number>();
  const lowLink = new Map<PlanKey, number>();
  const onStack = new Set<PlanKey>();
  const stack: PlanKey[] = [];
  const groups: PlanKey[][] = [];
  const visit = (start: PlanKey) => {
    const frames: Frame[] = [];
    const enter = (key: PlanKey) => {
      indexOf.set(key, indexOf.size);
      lowLink.set(key, indexOf.size - 1);
      stack.push(key);
      onStack.add(key);
      frames.push({ key, next: (edges.get(key) ?? []).values() });
    };
    enter(start);
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      const step = frame.next.next();
      if (step.done !== true) {
        const blocker = step.value;
        if (!indexOf.has(blocker)) {
          enter(blocker);
        } else if (onStack.has(blocker)) {
          lowLink.set(frame.key, Math.min(lowLink.get(frame.key) ?? 0, indexOf.get(blocker) ?? 0));
        }
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      const low = lowLink.get(frame.key) ?? 0;
      if (parent !== undefined) {
        lowLink.set(parent.key, Math.min(lowLink.get(parent.key) ?? 0, low));
      }
      if (low === indexOf.get(frame.key)) {
        const group: PlanKey[] = [];
        for (let key = stack.pop(); key !== undefined; key = stack.pop()) {
          onStack.delete(key);
          group.push(key);
          if (key === frame.key) {
            break;
          }
        }
        if (group.length > 1) {
          groups.push(group);
        }
      }
    }
  };
  for (const key of order) {
    if (!indexOf.has(key)) {
      visit(key);
    }
  }
  const position = new Map(order.map((key, index) => [key, index]));
  const positionOf = (key: PlanKey) => position.get(key) ?? 0;
  const firstOf = (group: readonly PlanKey[]) =>
    group.reduce((first, key) => Math.min(first, positionOf(key)), Infinity);
  return groups
    .map((group) => group.sort((a, b) => positionOf(a) - positionOf(b)))
    .sort((a, b) => firstOf(a) - firstOf(b));
}

function invalid(problems: readonly PlanProblem[]): Result<never, InvalidPlan> {
  return err({
    code: 'InvalidPlan',
    message: `The plan has ${String(problems.length)} problem(s); fix them all and propose again.`,
    problems,
  });
}

/**
 * Parses a proposed plan, shaped `{ tickets: [{ key, title, description?, lane, blocked_by? }] }`.
 * A plan past the size limits gets only those problems, so oversized input is never walked;
 * otherwise every problem is returned, including each cycle.
 */
export function parsePlanDraft(input: unknown): Result<PlanDraft, InvalidPlan> {
  if (!isRecord(input) || !Array.isArray(input['tickets'])) {
    return invalid([
      problem('plan', 'invalid_shape', 'A plan is an object with a list of tickets.'),
    ]);
  }
  const limits = limitProblems(input);
  if (limits.length > 0) {
    return invalid(limits);
  }
  const problems: PlanProblem[] = [];
  if (Object.keys(input).some((field) => field !== 'tickets')) {
    problems.push(problem('plan', 'invalid_shape', 'A plan has only a list of tickets.'));
  }
  const rawTickets: readonly unknown[] = input['tickets'];
  if (rawTickets.length === 0) {
    problems.push(problem('tickets', 'no_tickets', 'A plan proposes at least one ticket.'));
  }
  const drafts = rawTickets.map((ticket, index) => parseDraft(ticket, index, problems));
  const firstIndexOf = new Map<PlanKey, number>();
  drafts.forEach((draft, index) => {
    if (draft.key === undefined) {
      return;
    }
    const first = firstIndexOf.get(draft.key);
    if (first === undefined) {
      firstIndexOf.set(draft.key, index);
    } else {
      problems.push(
        problem(
          `tickets[${String(index)}].key`,
          'duplicate_key',
          `The key ${draft.key} is used by tickets[${String(first)}] already.`,
        ),
      );
    }
  });
  const keys = new Set(firstIndexOf.keys());
  const edges = new Map<PlanKey, readonly PlanKey[]>();
  const blockersByIndex = drafts.map((draft, index) => {
    const blockers = parseBlockers(draft, index, keys, problems);
    if (draft.key !== undefined && firstIndexOf.get(draft.key) === index) {
      edges.set(draft.key, blockers);
    }
    return blockers;
  });
  for (const group of findPlanCycles([...keys], edges)) {
    problems.push(
      problem(
        'tickets',
        'cycle',
        `Tickets ${group.join(', ')} wait for each other in a cycle, so none could start.`,
      ),
    );
  }
  if (problems.length > 0) {
    return invalid(problems);
  }
  const tickets = drafts.map((draft, index) => {
    const { key, title, description, lane } = draft;
    if (
      key === undefined ||
      title === undefined ||
      description === undefined ||
      lane === undefined
    ) {
      throw new Error('A draft without problems lacks a field.');
    }
    return { key, title, description, lane, blockedBy: blockersByIndex[index] ?? [] };
  });
  const plan: { readonly tickets: readonly TicketDraft[] } = { tickets };
  // Safe: every check above passed, which is the definition of a plan.
  return ok(plan as PlanDraft);
}

/** A plan as stored and as an agent writes it: snake case, the shape `parsePlanDraft` reads. */
export function planDraftJson(plan: PlanDraft): {
  readonly tickets: readonly {
    readonly key: string;
    readonly title: string;
    readonly description: string;
    readonly lane: string;
    readonly blocked_by: readonly string[];
  }[];
} {
  return {
    tickets: plan.tickets.map((ticket) => ({
      key: ticket.key,
      title: ticket.title,
      description: ticket.description,
      lane: ticket.lane,
      blocked_by: ticket.blockedBy,
    })),
  };
}
