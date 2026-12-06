import { Outlet } from '@tanstack/react-router';
import './AppShell.css';
import { Sidebar } from './Sidebar.tsx';

export function AppShell() {
  return (
    <div className="shell-shell">
      <Sidebar />
      <main className="shell-content">
        <Outlet />
      </main>
    </div>
  );
}
