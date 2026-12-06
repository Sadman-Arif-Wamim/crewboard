import type { ReactNode } from 'react';
import './AuthLayout.css';
import { Logo } from './Logo.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';

/** The frame of the sign-in screens: logo and theme button, one centred card, a closing note. */
export function AuthLayout({ children }: { readonly children: ReactNode }) {
  return (
    <div className="auth-page">
      <header className="auth-header">
        <Logo />
        <ThemeToggle />
      </header>
      <main className="auth-main">
        <div className="auth-card">{children}</div>
      </main>
      <footer className="auth-footer">
        <p>crewboard stores no passwords. Your private key never leaves your device.</p>
      </footer>
    </div>
  );
}
