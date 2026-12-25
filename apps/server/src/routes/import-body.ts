// How the API shows an attempt to import a repository (ADR 0051).
import {
  importFailureReasons,
  importFailureText,
  importPhases,
  repositoryUrlText,
  type RepositoryImport,
} from '@crewboard/domain';
import { z } from 'zod';

export const importAttemptSchema = z.object({
  id: z.string(),
  status: z.enum(['running', 'succeeded', 'failed']),
  phase: z
    .enum(importPhases)
    .nullable()
    .describe('What the worker is doing now; null once the import has ended.'),
  url: z
    .string()
    .nullable()
    .describe('The address it is cloned from; null when it was uploaded as a bundle.'),
  bytes: z
    .number()
    .int()
    .describe('The size of the uploaded bundle, or how much has been fetched from the address.'),
  reason: z.enum(importFailureReasons).nullable().describe('Why it failed; null unless it did.'),
  message: z.string().nullable().describe('The reason in words for a person.'),
  requested_at: z.string().describe('UTC, ISO 8601.'),
  ended_at: z.string().nullable().describe('UTC, ISO 8601; null while it runs.'),
});

export function importAttemptBody(attempt: RepositoryImport): z.input<typeof importAttemptSchema> {
  const isFailed = attempt.status === 'failed';
  return {
    id: attempt.id,
    status: attempt.status,
    phase: attempt.status === 'running' ? attempt.phase : null,
    url: attempt.source === 'url' ? repositoryUrlText(attempt.url) : null,
    bytes: attempt.bytes,
    reason: isFailed ? attempt.reason : null,
    message: isFailed ? importFailureText(attempt.reason) : null,
    requested_at: new Date(attempt.requestedAtEpochMs).toISOString(),
    ended_at: attempt.status === 'running' ? null : new Date(attempt.endedAtEpochMs).toISOString(),
  };
}
