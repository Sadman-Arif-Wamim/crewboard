import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useRouteContext } from '@tanstack/react-router';
import { EmptyState } from '../components/EmptyState.tsx';
import { BoardIcon } from '../components/icons.tsx';
import { TopBar } from '../components/TopBar.tsx';
import { isSettingUp, projectsQuery } from '../projects.ts';

const workspace = getRouteApi('/_signed-in/_workspace');
const projectRoute = getRouteApi('/_signed-in/_workspace/projects/$projectId');

/** One project's board. Its tickets arrive with a later issue; until then it says what is next. */
export function ProjectPage() {
  const { organization } = workspace.useRouteContext();
  const { projectId } = projectRoute.useParams();
  const { api } = useRouteContext({ from: '__root__' });
  const projects = useQuery(projectsQuery(api, organization.id));
  const project = projects.data?.find((candidate) => candidate.id === projectId);

  if (projects.isPending) {
    return <TopBar page="Board" />;
  }
  if (project === undefined) {
    return (
      <>
        <title>crewboard · Project not found</title>
        <TopBar page="Project not found" />
        <h1 className="visually-hidden">Project not found</h1>
        <EmptyState icon={<BoardIcon />} title="This project doesn’t exist">
          It may belong to another organization. Choose a project from the sidebar.
        </EmptyState>
      </>
    );
  }
  return (
    <>
      <title>{`crewboard · ${project.name}`}</title>
      <TopBar project={project.name} page="Board" />
      <h1 className="visually-hidden">{`${project.name} board`}</h1>
      {/* Polite, so the change from "Setting up" to ready is announced without a reload. */}
      <div aria-live="polite">
        {isSettingUp(project) ? (
          <EmptyState icon={<BoardIcon />} title="Setting up the repository">
            crewboard is creating the repository for {project.name}. This page updates when it’s
            ready.
          </EmptyState>
        ) : (
          <EmptyState icon={<BoardIcon />} title="No tickets yet">
            Tickets created in {project.name} appear here, on its board.
          </EmptyState>
        )}
      </div>
    </>
  );
}
