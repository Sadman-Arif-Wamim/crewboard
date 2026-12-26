import type { Project } from '../api.ts';
import { projectBundleUrl } from '../repository-import.ts';
import { ImportNotice } from './ImportNotice.tsx';
import './controls.css';
import './ImportPanel.css';

/** Above a project's board: what its import left out, if it was imported, and its download. */
export function RepositoryLine({
  organizationId,
  project,
}: {
  readonly organizationId: string;
  readonly project: Project;
}) {
  return (
    <div className="repository-line">
      {project.import === null ? null : <ImportNotice organizationId={organizationId} />}
      {/* The browser saves it as it arrives: a repository may be too large to hold in the page. */}
      <a className="control-link" href={projectBundleUrl(organizationId, project.id)} download>
        Download main as a git bundle
      </a>
    </div>
  );
}
