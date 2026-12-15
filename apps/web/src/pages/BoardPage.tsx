import { useQuery } from '@tanstack/react-query';
import { Navigate, getRouteApi, useRouteContext } from '@tanstack/react-router';
import { useOpenCreateProject } from '../components/create-project.tsx';
import { EmptyState } from '../components/EmptyState.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import { BoardIcon, PlusIcon } from '../components/icons.tsx';
import { TopBar } from '../components/TopBar.tsx';
import { projectsQuery } from '../projects.ts';

const workspace = getRouteApi('/_signed-in/_workspace');

/** The board of the organization's first project, or, before it has one, the way to create it. */
export function BoardPage() {
  const { organization } = workspace.useRouteContext();
  const { api } = useRouteContext({ from: '__root__' });
  const projects = useQuery(projectsQuery(api, organization.id));
  const openCreateProject = useOpenCreateProject();
  const [first] = projects.data ?? [];
  // The route sends people on before this renders; this covers a project created meanwhile.
  if (first !== undefined) {
    return <Navigate to="/projects/$projectId" params={{ projectId: first.id }} replace />;
  }
  return (
    <>
      <title>crewboard · Board</title>
      <StepHeading className="visually-hidden">Board</StepHeading>
      <TopBar page="Board" />
      <EmptyState
        icon={<BoardIcon />}
        title="No projects yet"
        action={
          <button type="button" className="empty-button" onClick={openCreateProject}>
            <PlusIcon />
            Create project
          </button>
        }
      >
        A project holds a repository and the board of tickets that agents work on.
      </EmptyState>
    </>
  );
}
