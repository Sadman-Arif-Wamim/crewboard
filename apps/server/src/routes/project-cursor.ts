import { err, ok, ProjectId, type DomainError, type Result } from '@crewboard/kernel';

/** A `cursor` query parameter that no page of this list returned. */
export type InvalidCursor = DomainError<'InvalidCursor'>;

const invalidCursor: InvalidCursor = {
  code: 'InvalidCursor',
  message: 'The cursor is not one this list returned. Send next_cursor unchanged, or leave it out.',
};

// Opaque to clients (ADR 0024). The version lets a later sort order change what a cursor holds
// while cursors already handed out are still read, or refused, deliberately.
const version = 'v1:';

/** The cursor of the page that starts after `afterId`. */
export function projectCursor(afterId: ProjectId): string {
  return Buffer.from(`${version}${afterId}`, 'utf8').toString('base64url');
}

/** The project a cursor's page starts after. */
export function parseProjectCursor(cursor: string): Result<ProjectId, InvalidCursor> {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!decoded.startsWith(version)) {
    return err(invalidCursor);
  }
  const afterId = ProjectId.parse(decoded.slice(version.length));
  // Node's decoder skips characters outside the alphabet, so only an exact round trip counts.
  return afterId.ok && projectCursor(afterId.value) === cursor
    ? ok(afterId.value)
    : err(invalidCursor);
}
