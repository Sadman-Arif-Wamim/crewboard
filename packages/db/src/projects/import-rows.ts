import {
  importFailureReasons,
  importPhases,
  importSources,
  parseRepositoryUrl,
  type ImportedFrom,
  type RepositoryImport,
} from '@crewboard/domain';
import { assertNever, ImportId, OrgId, ProjectId, UserId } from '@crewboard/kernel';
import { dateField, integerField, nullableStringField, stringField } from '../rows.ts';

export const importColumns =
  'id, org_id, project_id, source, url, bytes, requested_by, requested_at, expires_at, status, phase, reason, ended_at';

function oneOf<Value extends string>(values: readonly Value[], stored: string | null): Value {
  const found = values.find((value) => value === stored);
  if (found === undefined) {
    throw new Error('A stored import holds a value this release does not know.');
  }
  return found;
}

/** Where the repository comes from. An address is parsed again, as whatever it was stored by. */
function sourceFrom(row: unknown): ImportedFrom {
  const source = oneOf(importSources, stringField(row, 'source'));
  const bytes = integerField(row, 'bytes');
  switch (source) {
    case 'bundle':
      return { source, bytes };
    case 'url': {
      const url = parseRepositoryUrl(stringField(row, 'url'));
      if (!url.ok) {
        throw new Error('A stored import holds an address that does not parse.');
      }
      return { source, url: url.value, bytes };
    }
    default:
      return assertNever(source);
  }
}

/** An attempt from its row. Throws if the row does not parse, which is a fault. */
export function importFrom(row: unknown): RepositoryImport {
  const id = ImportId.parse(stringField(row, 'id'));
  const orgId = OrgId.parse(stringField(row, 'org_id'));
  const projectId = ProjectId.parse(stringField(row, 'project_id'));
  const requestedBy = UserId.parse(stringField(row, 'requested_by'));
  if (!id.ok || !orgId.ok || !projectId.ok || !requestedBy.ok) {
    throw new Error('A stored import does not parse.');
  }
  const base = {
    ...sourceFrom(row),
    id: id.value,
    orgId: orgId.value,
    projectId: projectId.value,
    requestedBy: requestedBy.value,
    requestedAtEpochMs: dateField(row, 'requested_at').getTime(),
  };
  const status = oneOf(['running', 'succeeded', 'failed'], stringField(row, 'status'));
  switch (status) {
    case 'running':
      return {
        ...base,
        status,
        phase: oneOf(importPhases, stringField(row, 'phase')),
        expiresAtEpochMs: dateField(row, 'expires_at').getTime(),
      };
    case 'succeeded':
      return { ...base, status, endedAtEpochMs: dateField(row, 'ended_at').getTime() };
    case 'failed':
      return {
        ...base,
        status,
        reason: oneOf(importFailureReasons, nullableStringField(row, 'reason')),
        endedAtEpochMs: dateField(row, 'ended_at').getTime(),
      };
  }
}
