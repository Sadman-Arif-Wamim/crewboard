import { parseRunnerName, type Runner, type RunnerPairing } from '@crewboard/domain';
import { OrgId, RunnerId, RunnerPairingId, UserId } from '@crewboard/kernel';
import {
  dateField,
  integerField,
  nullableDateField,
  nullableStringField,
  stringField,
} from '../rows.ts';

export const runnerColumns = 'id, org_id, name, approved_by, paired_at, last_seen_at';

export const pairingColumns =
  'id, org_id, name, requested_at, expires_at, failed_code_attempts, approved_by, approved_at, claimed_at, runner_id';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('A stored runner or pairing request does not parse.');
  }
  return result.value;
}

export function runnerFrom(row: unknown): Runner {
  return {
    id: parsed(RunnerId.parse(stringField(row, 'id'))),
    orgId: parsed(OrgId.parse(stringField(row, 'org_id'))),
    name: parsed(parseRunnerName(stringField(row, 'name'))),
    approvedBy: parsed(UserId.parse(stringField(row, 'approved_by'))),
    pairedAtEpochMs: dateField(row, 'paired_at').getTime(),
    lastSeenAtEpochMs: dateField(row, 'last_seen_at').getTime(),
  };
}

/** A request's state follows from which of its columns are set; the table's checks keep them whole. */
export function pairingFrom(row: unknown): RunnerPairing {
  const base = {
    id: parsed(RunnerPairingId.parse(stringField(row, 'id'))),
    orgId: parsed(OrgId.parse(stringField(row, 'org_id'))),
    name: parsed(parseRunnerName(stringField(row, 'name'))),
    requestedAtEpochMs: dateField(row, 'requested_at').getTime(),
    expiresAtEpochMs: dateField(row, 'expires_at').getTime(),
  };
  const approvedBy = nullableStringField(row, 'approved_by');
  const approvedAt = nullableDateField(row, 'approved_at');
  if (approvedBy === null || approvedAt === null) {
    return {
      ...base,
      status: 'pending',
      failedCodeAttempts: integerField(row, 'failed_code_attempts'),
    };
  }
  const approval = {
    approvedBy: parsed(UserId.parse(approvedBy)),
    approvedAtEpochMs: approvedAt.getTime(),
  };
  const claimedAt = nullableDateField(row, 'claimed_at');
  const runnerId = nullableStringField(row, 'runner_id');
  if (claimedAt === null || runnerId === null) {
    return { ...base, ...approval, status: 'approved' };
  }
  return {
    ...base,
    ...approval,
    status: 'claimed',
    claimedAtEpochMs: claimedAt.getTime(),
    runnerId: parsed(RunnerId.parse(runnerId)),
  };
}
