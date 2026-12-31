import {
  labelKey,
  parseLabelName,
  sortedLabels,
  type LabelName,
  type Ticket,
} from '@crewboard/domain';
import { TicketId, type OrgId, type ProjectId } from '@crewboard/kernel';
import { stringField } from '../rows.ts';
import type { QueryRunner } from '../transaction.ts';

/** Every label a ticket of the project has: one range of the primary key. */
const projectLabelsSql = 'SELECT name FROM project_labels WHERE org_id = $1 AND project_id = $2';

/** The labels of the tickets in $2: one range of the primary key per ticket. */
export const ticketLabelsSql = `SELECT t.ticket_id, l.name FROM ticket_labels AS t
JOIN project_labels AS l
  ON l.org_id = t.org_id AND l.project_id = t.project_id AND l.key = t.label_key
WHERE t.org_id = $1 AND t.ticket_id = ANY($2::uuid[])`;

/** Leaves a label the project has as it is, with the spelling it was first given. */
const makeLabelSql = `INSERT INTO project_labels (org_id, project_id, key, name)
VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, project_id, key) DO NOTHING`;

const labelTicketSql = `INSERT INTO ticket_labels (org_id, project_id, ticket_id, label_key)
VALUES ($1, $2, $3, $4)`;

function labelNameFrom(row: unknown): LabelName {
  const name = parseLabelName(stringField(row, 'name'));
  if (!name.ok) {
    throw new Error('A stored label does not parse.');
  }
  return name.value;
}

/** Every label in use in the project, in the order they are shown. */
export async function projectLabelsOf(
  runner: QueryRunner,
  orgId: OrgId,
  projectId: ProjectId,
): Promise<readonly LabelName[]> {
  const found = await runner.query(projectLabelsSql, [orgId, projectId]);
  return sortedLabels(found.rows.map(labelNameFrom));
}

/** The labels of those of `ticketIds` that have some, each list in the order they are shown. */
export async function labelsOf(
  runner: QueryRunner,
  orgId: OrgId,
  ticketIds: readonly TicketId[],
): Promise<ReadonlyMap<TicketId, readonly LabelName[]>> {
  const lists = new Map<TicketId, LabelName[]>();
  if (ticketIds.length === 0) {
    return lists;
  }
  for (const row of (await runner.query(ticketLabelsSql, [orgId, ticketIds])).rows) {
    const ticketId = TicketId.parse(stringField(row, 'ticket_id'));
    if (!ticketId.ok) {
      throw new Error('A stored ticket_id is not a ticket ID.');
    }
    const labels = lists.get(ticketId.value) ?? [];
    labels.push(labelNameFrom(row));
    lists.set(ticketId.value, labels);
  }
  return new Map([...lists].map(([id, labels]) => [id, sortedLabels(labels)]));
}

/** Puts a label on a ticket that lacks it, making the label if the project has none such. */
export async function putLabelOn(
  runner: QueryRunner,
  orgId: OrgId,
  ticket: Pick<Ticket, 'id' | 'projectId'>,
  label: LabelName,
): Promise<void> {
  const key = labelKey(label);
  await runner.query(makeLabelSql, [orgId, ticket.projectId, key, label]);
  await runner.query(labelTicketSql, [orgId, ticket.projectId, ticket.id, key]);
}
