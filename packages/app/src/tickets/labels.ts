// A ticket's labels, which people change in any status: they sort the board, and agents never see them
// (ADR 0058).
import {
  decideAddLabel,
  decideRemoveLabel,
  parseLabelName,
  sortedLabels,
  ticketEdited,
  type InvalidLabel,
  type LabelLimitReached,
  type LabelName,
  type LabelsInUse,
} from '@crewboard/domain';
import {
  ok,
  type Clock,
  type ProjectId,
  type Result,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ChangedTicket, LabelStore } from './draft-ports.ts';
import type { TicketNotFound } from './ports.ts';

export interface LabelDeps {
  readonly clock: Clock;
  /** Inside a transaction of the organization that owns the project. */
  readonly store: LabelStore;
  readonly tracer: Tracer;
}

export interface LabelInput {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  /** As a person typed it. */
  readonly label: string;
  readonly changedBy: UserId;
  /** The W3C trace ID of the request, recorded on the event. */
  readonly traceId: string;
}

export type RemoveLabelFailure = InvalidLabel | ProjectNotFound | TicketNotFound;
export type AddLabelFailure = RemoveLabelFailure | LabelLimitReached;

/**
 * Locks the project, so two changes of its labels run one after another, then changes one label. Two
 * people who change different labels at once both succeed, so there is no revision to name.
 */
async function changeLabel<Refusal>(
  deps: LabelDeps,
  input: LabelInput,
  decide: (inUse: LabelsInUse, label: LabelName) => Result<LabelName | undefined, Refusal>,
  change: 'add' | 'remove',
): Promise<Result<ChangedTicket, RemoveLabelFailure | Refusal>> {
  const label = parseLabelName(input.label);
  if (!label.ok) {
    return label;
  }
  const locked = await deps.store.lockLabels(input.projectId, input.ticketId);
  if (!locked.ok) {
    return locked;
  }
  const { ticket: current, project } = locked.value;
  const decision = decide({ ticket: current.labels, project }, label.value);
  if (!decision.ok) {
    return decision;
  }
  const changed = decision.value;
  if (changed === undefined) {
    return ok({ ...current, eventSeq: await deps.store.latestEventSeq() });
  }
  const event = ticketEdited(deps, current.ticket, input.changedBy, ['labels']);
  const { eventSeq } = await deps.store[change](changed, event, input.traceId);
  const labels =
    change === 'add'
      ? sortedLabels([...current.labels, changed])
      : current.labels.filter((kept) => kept !== changed);
  return ok({ ...current, labels, eventSeq });
}

/** Puts a label on a ticket, as a member of its organization. One it has already changes nothing. */
export function addLabel(
  deps: LabelDeps,
  input: LabelInput,
): Promise<Result<ChangedTicket, AddLabelFailure>> {
  return inUseCaseSpan(deps.tracer, 'addLabel', () =>
    changeLabel(deps, input, decideAddLabel, 'add'),
  );
}

/** Takes a label off a ticket, as a member of its organization. One it lacks changes nothing. */
export function removeLabel(
  deps: LabelDeps,
  input: LabelInput,
): Promise<Result<ChangedTicket, RemoveLabelFailure>> {
  return inUseCaseSpan(deps.tracer, 'removeLabel', () =>
    changeLabel(
      deps,
      input,
      (inUse, label) => ok(decideRemoveLabel(inUse.ticket, label)),
      'remove',
    ),
  );
}
