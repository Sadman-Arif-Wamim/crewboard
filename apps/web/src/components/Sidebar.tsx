import { Link, getRouteApi } from '@tanstack/react-router';
import { initialsOf, organizationTone, roleLabel } from '../organization.ts';
import './controls.css';
import { AgentIcon, BoardIcon, ChevronDownIcon, SignOutIcon } from './icons.tsx';
import { Logo } from './Logo.tsx';
import './Sidebar.css';
import { useSignOut } from './use-sign-out.ts';

const workspace = getRouteApi('/_signed-in/_workspace');

export function Sidebar() {
  const { me, organization } = workspace.useRouteContext();
  const signOut = useSignOut();
  const tone = organizationTone(me.organizations, organization.id);
  const activeLink = { className: 'sidebar-active' };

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
      </nav>
      <h2 className="sidebar-section-title">Projects</h2>
      <p className="sidebar-none">None yet</p>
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
            signOut.mutate(organization.id);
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
