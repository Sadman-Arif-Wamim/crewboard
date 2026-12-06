import type { ReactNode } from 'react';
import './EmptyState.css';

export function EmptyState({
  icon,
  title,
  children,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="empty-page">
      <section className="empty-state" aria-labelledby="empty-state-title">
        <span className="empty-icon">{icon}</span>
        <h2 id="empty-state-title" className="empty-title">
          {title}
        </h2>
        <p className="empty-text">{children}</p>
      </section>
    </div>
  );
}
