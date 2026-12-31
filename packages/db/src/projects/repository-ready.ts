import type { OrgId, ProjectId } from '@crewboard/kernel';
import { booleanField } from '../rows.ts';
import type { QueryRunner } from '../transaction.ts';

const repositoryReadySql = `SELECT r.project_id IS NOT NULL AS ready
FROM projects AS p
LEFT JOIN project_repositories AS r ON r.org_id = p.org_id AND r.project_id = p.id
WHERE p.org_id = $1 AND p.id = $2`;

/** Whether the project's repository is ready to work in; undefined if there is no such project. */
export async function repositoryReadyOf(
  runner: QueryRunner,
  orgId: OrgId,
  projectId: ProjectId,
): Promise<boolean | undefined> {
  const [row] = (await runner.query(repositoryReadySql, [orgId, projectId])).rows;
  return row === undefined ? undefined : booleanField(row, 'ready');
}
