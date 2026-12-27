import { useQuery } from '@tanstack/react-query';
import { Outlet, getRouteApi, useRouteContext } from '@tanstack/react-router';
import { Board } from '../components/Board.tsx';
import { BriefsSection } from '../components/BriefsSection.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { ImportPanel } from '../components/ImportPanel.tsx';
import { RepositoryLine } from '../components/RepositoryLine.tsx';
import { Skeleton } from '../components/Skeleton.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import { BoardIcon } from '../components/icons.tsx';
import { TestAdvice } from '../components/TestAdvice.tsx';
import { TopBar } from '../components/TopBar.tsx';
import { isSettingUp, projectsQuery } from '../projects.ts';

const workspace = getRouteApi('/_signed-in/_workspace');
const projectRoute = getRouteApi('/_signed-in/_workspace/projects/$projectId');

/** One project's board, once its repository is ready. */
export function ProjectPage() {
  const { organization } = workspace.useRouteContext();
  const { projectId } = projectRoute.useParams();
  const { api } = useRouteContext({ from: '__root__' });
  const projects = useQuery(projectsQuery(api, organization.id));
  const project = projects.data?.find((candidate) => candidate.id === projectId);

  if (projects.isPending) {
    return (
      <>
        <TopBar page="Board" />
        <Skeleton shape="board" label="Loading the project…" />
      </>
    );
  }
  if (project === undefined) {
    return (
      <>
        <title>crewboard · Project not found</title>
        <StepHeading key={`missing-${projectId}`} className="visually-hidden">
          Project not found
        </StepHeading>
        <TopBar page="Project not found" />
        <EmptyState icon={<BoardIcon />} title="This project doesn’t exist">
          It may belong to another organization. Choose a project from the sidebar.
        </EmptyState>
      </>
    );
  }
  return (
    <>
      <title>{`crewboard · ${project.name}`}</title>
      {/* Keyed by project, so moving to another project mounts a heading that takes focus. */}
      <StepHeading key={projectId} className="visually-hidden">
        {`${project.name} board`}
      </StepHeading>
      <TopBar project={project.name} page="Board" />
      {/* Polite, so the change from "Setting up" to ready is announced without a reload. The
          board stays outside it: its own changes are not this region's to announce. */}
      <div aria-live="polite">
        {isSettingUp(project) && project.import === null ? (
          <EmptyState icon={<BoardIcon />} title="Setting up the repository">
            crewboard is creating the repository for {project.name}. This page updates when it’s
            ready.
          </EmptyState>
        ) : null}
        {isSettingUp(project) ? null : <p className="visually-hidden">The repository is ready.</p>}
      </div>
      {isSettingUp(project) && project.import !== null ? (
        // Keyed by project, so an upload never carries over to another project's page.
        <ImportPanel
          key={project.id}
          organizationId={organization.id}
          projectId={project.id}
          projectName={project.name}
          imported={project.import}
        />
      ) : null}
      {isSettingUp(project) ? null : (
        <>
          <RepositoryLine organizationId={organization.id} project={project} />
          <TestAdvice organizationId={organization.id} projectId={projectId} />
          <BriefsSection organizationId={organization.id} projectId={projectId} />
          <Board
            organizationId={organization.id}
            projectId={projectId}
            projectName={project.name}
          />
        </>
      )}
      {/* A ticket's panel, when the URL names one. */}
      <Outlet />
    </>
  );
}
