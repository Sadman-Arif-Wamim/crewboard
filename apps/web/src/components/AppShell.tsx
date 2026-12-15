import { Outlet, getRouteApi } from '@tanstack/react-router';
import './AppShell.css';
import { CreateProjectProvider } from './create-project.tsx';
import { Sidebar } from './Sidebar.tsx';

const workspace = getRouteApi('/_signed-in/_workspace');

export function AppShell() {
  const { organization } = workspace.useRouteContext();
  return (
    <CreateProjectProvider organizationId={organization.id}>
      <div className="shell-shell">
        <Sidebar />
        <main className="shell-content">
          <Outlet />
        </main>
      </div>
    </CreateProjectProvider>
  );
}
