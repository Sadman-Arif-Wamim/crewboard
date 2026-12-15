import type { ReactNode } from 'react';
import './EmptyState.css';

export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly children: ReactNode;
  /** A button or link that offers the way forward, such as creating the first project. */
  readonly action?: ReactNode;
}) {
  return (
    <div className="empty-page">
      <section className="empty-state" aria-labelledby="empty-state-title">
        <span className="empty-icon">{icon}</span>
        <h2 id="empty-state-title" className="empty-title">
          {title}
        </h2>
        <p className="empty-text">{children}</p>
        {action === undefined ? null : <div className="empty-action">{action}</div>}
      </section>
    </div>
  );
}
