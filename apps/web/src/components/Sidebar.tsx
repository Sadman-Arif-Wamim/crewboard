import { useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useRouteContext } from '@tanstack/react-router';
import type { Project } from '../api.ts';
import { initialsOf, organizationTone, roleLabel } from '../organization.ts';
import { isSettingUp, projectsQuery } from '../projects.ts';
import { setupLabel } from '../repository-import.ts';
import './controls.css';
import { useOpenCreateProject } from './create-project.tsx';
import {
  AgentIcon,
  BoardIcon,
  ChevronDownIcon,
  PeopleIcon,
  PlusIcon,
  SignOutIcon,
} from './icons.tsx';
import { Logo } from './Logo.tsx';
import { Skeleton } from './Skeleton.tsx';
import './Sidebar.css';
import { useSignOut } from './use-sign-out.ts';

const workspace = getRouteApi('/_signed-in/_workspace');

/** Each project's mark, in turn: colour only tells projects apart, their names say which. */
const markColours = ['acc', 'ok', 'info', 'warn'] as const;
const activeLink = { className: 'sidebar-active' };

function ProjectLinks({ projects }: { readonly projects: readonly Project[] }) {
  if (projects.length === 0) {
    return <p className="sidebar-none">None yet</p>;
  }
  return (
    <nav aria-labelledby="sidebar-projects-title">
      <ul className="sidebar-projects">
        {projects.map((project, index) => (
          <li key={project.id}>
            <Link
              to="/projects/$projectId"
              params={{ projectId: project.id }}
              className="sidebar-project"
              activeProps={activeLink}
            >
              <span
                className={`sidebar-project-mark mark-${markColours[index % markColours.length] ?? 'acc'}`}
                aria-hidden="true"
              />
              <span className="sidebar-project-name">{project.name}</span>
              {isSettingUp(project) ? (
                <span className="sidebar-setting-up">
                  <span className="visually-hidden">, </span>
                  {setupLabel(project)}
                </span>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function Sidebar() {
  const { me, organization } = workspace.useRouteContext();
  const { api } = useRouteContext({ from: '__root__' });
  const projects = useQuery(projectsQuery(api, organization.id));
  const openCreateProject = useOpenCreateProject();
  const signOut = useSignOut();
  const tone = organizationTone(me.organizations, organization.id);

  return (
    <aside className="sidebar" aria-label="Sidebar">
      <div className="sidebar-brand">
        <Logo />
      </div>
      {/* No aria-label: the accessible name comes from the visible name, then hidden words. */}
      <Link to="/choose-organization" className="sidebar-organization">
        <span className={`sidebar-organization-tile tone-${tone}`} aria-hidden="true">
          {initialsOf(organization.name)}
        </span>
        <span className="sidebar-organization-name">
          {organization.name}
          <span className="visually-hidden">, switch organization</span>
        </span>
        <ChevronDownIcon />
      </Link>
      <nav className="sidebar-nav" aria-label="Main">
        <Link to="/board" className="sidebar-nav-link" activeProps={activeLink}>
          <BoardIcon />
          Board
        </Link>
        <Link to="/agents" className="sidebar-nav-link" activeProps={activeLink}>
          <AgentIcon />
          Agents and runs
        </Link>
        <Link to="/members" className="sidebar-nav-link" activeProps={activeLink}>
          <PeopleIcon />
          Members
        </Link>
      </nav>
      <div className="sidebar-section">
        <h2 id="sidebar-projects-title" className="sidebar-section-title">
          Projects
        </h2>
        <button
          type="button"
          className="sidebar-section-action"
          aria-label="New project"
          onClick={openCreateProject}
        >
          <PlusIcon size={14} />
        </button>
      </div>
      {projects.isPending ? (
        <div className="sidebar-none">
          <Skeleton label="Loading…" />
        </div>
      ) : projects.isError ? (
        <p className="sidebar-error" role="alert">
          Couldn’t load projects.
        </p>
      ) : (
        <ProjectLinks projects={projects.data} />
      )}
      <div className="sidebar-person">
        <span className="sidebar-avatar tone-acc" aria-hidden="true">
          {initialsOf(me.user.display_name)}
        </span>
        <span className="sidebar-person-text">
          <span className="sidebar-person-name">{me.user.display_name}</span>
          <span className="sidebar-person-role">{roleLabel(organization.role)}</span>
        </span>
        <button
          type="button"
          className="control-icon-button sidebar-sign-out"
          aria-label="Sign out"
          disabled={signOut.isPending}
          onClick={() => {
            signOut.mutate();
          }}
        >
          <SignOutIcon />
        </button>
      </div>
      {signOut.isError ? (
        <p className="sidebar-error" role="alert">
          Couldn’t sign out. Try again.
        </p>
      ) : null}
    </aside>
  );
}
