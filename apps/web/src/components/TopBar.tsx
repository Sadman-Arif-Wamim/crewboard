import { getRouteApi } from '@tanstack/react-router';
import { ThemeToggle } from './ThemeToggle.tsx';
import './TopBar.css';

const workspace = getRouteApi('/_signed-in/_workspace');

/** The bar above each page: where you are, then the page's own actions and the theme button. */
export function TopBar({ page }: { readonly page: string }) {
  const { organization } = workspace.useRouteContext();
  return (
    <header className="topbar-bar">
      <nav className="topbar-breadcrumb" aria-label="Breadcrumb">
        <ol>
          <li>
            {organization.name}
            <span aria-hidden="true">/</span>
          </li>
          <li className="topbar-current" aria-current="page">
            {page}
          </li>
        </ol>
      </nav>
      <div className="topbar-spacer" />
      <ThemeToggle />
    </header>
  );
}
