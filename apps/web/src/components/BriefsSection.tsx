import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useNavigate, useRouteContext } from '@tanstack/react-router';
import { useState } from 'react';
import { briefStatusWords, briefsQuery } from '../briefs.ts';
import { BriefDialog } from './BriefDialog.tsx';
import './Briefs.css';

/** A project's briefs, newest first, each a way back to its plan; and a way to start one. */
export function BriefsSection({
  organizationId,
  projectId,
}: {
  readonly organizationId: string;
  readonly projectId: string;
}) {
  const { api } = useRouteContext({ from: '__root__' });
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(false);
  const briefs = useInfiniteQuery(briefsQuery(api, organizationId, projectId));
  const items = briefs.data?.pages.flatMap((page) => page.briefs) ?? [];

  return (
    <section className="briefs-section" aria-labelledby="briefs-title">
      <div className="briefs-head">
        <h2 id="briefs-title" className="briefs-title">
          Briefs
        </h2>
        <button
          type="button"
          className="briefs-new"
          onClick={() => {
            setIsOpen(true);
          }}
        >
          New brief
        </button>
      </div>
      {briefs.isPending ? <p className="briefs-none">Loading briefs…</p> : null}
      {briefs.isError ? (
        <p className="briefs-none" role="alert">
          Briefs couldn’t be loaded. Reload the page to try again.
        </p>
      ) : null}
      {briefs.isSuccess && items.length === 0 ? (
        <p className="briefs-none">
          No briefs yet. Describe what you want, and a planner proposes the tickets.
        </p>
      ) : null}
      {items.length > 0 ? (
        <ul className="briefs-list">
          {items.map((brief) => (
            <li key={brief.id} className="briefs-item">
              <Link
                className="briefs-link"
                to="/projects/$projectId/briefs/$briefId"
                params={{ projectId, briefId: brief.id }}
              >
                {brief.title}
              </Link>
              <span className={`briefs-status briefs-status-${brief.status}`}>
                {briefStatusWords(brief)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {briefs.hasNextPage ? (
        <button
          type="button"
          className="briefs-more"
          disabled={briefs.isFetchingNextPage}
          onClick={() => {
            void briefs.fetchNextPage();
          }}
        >
          {briefs.isFetchingNextPage ? 'Loading older briefs…' : 'Show older briefs'}
        </button>
      ) : null}
      <BriefDialog
        organizationId={organizationId}
        projectId={projectId}
        isOpen={isOpen}
        onClose={() => {
          setIsOpen(false);
        }}
        onSubmitted={(brief) => {
          setIsOpen(false);
          void navigate({
            to: '/projects/$projectId/briefs/$briefId',
            params: { projectId, briefId: brief.id },
          });
        }}
      />
    </section>
  );
}
