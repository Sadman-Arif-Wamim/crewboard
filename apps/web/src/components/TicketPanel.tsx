import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate, useRouteContext } from '@tanstack/react-router';
import { useEffect, useRef, type ReactNode } from 'react';
import type { Ticket } from '../api.ts';
import { statusLooks, ticketsQuery } from '../board.ts';
import {
  actorName,
  blockersOf,
  dependentsOf,
  eventWords,
  formatWhen,
  milestonesOf,
  ticketHistoryQuery,
  ticketQuery,
  type LinkedTicket,
  runsOf,
} from '../ticket-detail.ts';
import { visibleText } from '../review.ts';
import {
  engineWords,
  latestJob,
  runQuery,
  waitingRunRefetchMs,
  waitingWords,
} from '../run-view.ts';
import { ReviewSection } from './ReviewSection.tsx';
import { Skeleton } from './Skeleton.tsx';
import './TicketPanel.css';

const workspace = getRouteApi('/_signed-in/_workspace');
const panelRoute = getRouteApi('/_signed-in/_workspace/projects/$projectId/tickets/$ticketId');

/**
 * A heading that takes focus when it appears, so keyboard and screen reader users land in the
 * panel. Keyed by ticket, so following a dependency to another ticket focuses its heading too.
 */
function PanelHeading({ children }: { readonly children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <h2 ref={heading} tabIndex={-1} className="panel-title">
      {children}
    </h2>
  );
}

function StatusPill({ status }: { readonly status: Ticket['status'] }) {
  const look = statusLooks[status];
  return <span className={`panel-status panel-status-${look.tone}`}>{look.name}</span>;
}

/** A ticket this one is linked to, as a link to its own panel. */
function LinkedTicketItem({ linked }: { readonly linked: LinkedTicket }) {
  const { projectId } = panelRoute.useParams();
  if (linked.ticket === undefined) {
    return <li className="panel-link panel-link-missing">A ticket not on this board</li>;
  }
  return (
    <li>
      <Link
        to="/projects/$projectId/tickets/$ticketId"
        params={{ projectId, ticketId: linked.id }}
        className="panel-link"
      >
        <span className="panel-link-key mono">{linked.ticket.key}</span>{' '}
        <span className="panel-link-title">{linked.ticket.title}</span>
        <StatusPill status={linked.ticket.status} />
      </Link>
    </li>
  );
}

function LinkedTickets({
  label,
  none,
  linked,
}: {
  readonly label: string;
  readonly none: string;
  readonly linked: readonly LinkedTicket[];
}) {
  return (
    <div className="panel-links">
      <h4 className="panel-label">{label}</h4>
      {linked.length === 0 ? (
        <p className="panel-none">{none}</p>
      ) : (
        <ul className="panel-link-list">
          {linked.map((item) => (
            <LinkedTicketItem key={item.id} linked={item} />
          ))}
        </ul>
      )}
    </div>
  );
}

function History({ ticket, boardTickets }: { ticket: Ticket; boardTickets: readonly Ticket[] }) {
  const { organization, me } = workspace.useRouteContext();
  const { api } = useRouteContext({ from: '__root__' });
  const history = useInfiniteQuery(
    ticketHistoryQuery(api, organization.id, ticket.project_id, ticket.id),
  );
  const ticketOf = (id: string) => boardTickets.find((candidate) => candidate.id === id);

  if (history.isPending) {
    return <Skeleton label="Loading history…" />;
  }
  if (history.isError) {
    return (
      <div className="panel-none" role="alert">
        <p>The history couldn’t be loaded.</p>
        <button
          type="button"
          className="panel-button"
          onClick={() => {
            void history.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  const events = history.data.pages.flatMap((page) => page.events);
  const runs = runsOf(events);
  return (
    <>
      {runs.length === 0 ? null : (
        <div>
          <h4 className="panel-label">Runs</h4>
          <ul className="panel-link-list">
            {runs.map((run) => (
              <li key={run.id}>
                <Link className="panel-link" to="/runs/$runId" params={{ runId: run.id }}>
                  <span className="panel-link-title">
                    {run.stage === undefined ? 'A run' : `The ${run.stage} run`}
                  </span>
                  <span className="mono">{run.id.slice(-8)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {events.length === 0 ? (
        <p className="panel-none">Nothing has happened to it yet.</p>
      ) : (
        <ol className="panel-history">
          {events.map((event) => (
            <li key={event.id} className="panel-event">
              <span className="panel-event-dot" aria-hidden="true" />
              <span className="panel-event-words">{eventWords(event, ticketOf)}</span>
              <span className="panel-event-meta">
                {actorName(event.actor, me.user.id)} ·{' '}
                <time dateTime={event.occurred_at}>{formatWhen(event.occurred_at)}</time>
              </span>
              <span className="panel-event-seq mono">
                <span className="visually-hidden">Event </span>#{event.seq}
              </span>
            </li>
          ))}
        </ol>
      )}
      {history.hasNextPage ? (
        <button
          type="button"
          className="panel-button"
          disabled={history.isFetchingNextPage}
          onClick={() => {
            void history.fetchNextPage();
          }}
        >
          {history.isFetchingNextPage ? 'Loading older events…' : 'Show older events'}
        </button>
      ) : null}
    </>
  );
}

function Details({ ticket }: { readonly ticket: Ticket }) {
  const { me } = workspace.useRouteContext();
  return (
    <section className="panel-section" aria-labelledby="panel-details">
      <h3 id="panel-details" className="panel-section-title">
        Details
      </h3>
      <dl className="panel-details">
        {milestonesOf(ticket).map(({ label, at }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <time dateTime={at}>{formatWhen(at)}</time>
            </dd>
          </div>
        ))}
        {ticket.status === 'done' ? (
          <div>
            <dt>Approved by</dt>
            <dd>{actorName({ kind: 'user', user_id: ticket.approved_by }, me.user.id)}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

/** The engine working on the ticket now, or what its job waits for. Nothing until it is read. */
function RunNow({ runId }: { readonly runId: string }) {
  const { organization } = workspace.useRouteContext();
  const { api } = useRouteContext({ from: '__root__' });
  // Read again while shown, whatever its job does: the panel does not follow the run's events.
  const run = useQuery({
    ...runQuery(api, organization.id, runId),
    refetchInterval: waitingRunRefetchMs,
  });
  const job = run.data === undefined || run.data === null ? undefined : latestJob(run.data.value);
  if (job === undefined) {
    return null;
  }
  return (
    <p className="panel-run">
      {job.status === 'queued'
        ? `${waitingWords(job.waiting_for)}.`
        : `Engine: ${engineWords(job)}`}
    </p>
  );
}

function TicketDetail({ ticket }: { readonly ticket: Ticket }) {
  const { organization } = workspace.useRouteContext();
  const { api } = useRouteContext({ from: '__root__' });
  const board = useQuery(ticketsQuery(api, organization.id, ticket.project_id));
  const boardTickets = board.data ?? [];
  const dependents = dependentsOf(ticket.id, boardTickets).map((dependent) => ({
    id: dependent.id,
    ticket: dependent,
  }));
  return (
    <div className="panel-columns">
      <div className="panel-main">
        <div className="panel-facts">
          <StatusPill status={ticket.status} />
          <span className="panel-lane">
            <span className="visually-hidden">Lane: </span>
            {ticket.lane}
          </span>
        </div>
        <PanelHeading key={ticket.id}>{ticket.title}</PanelHeading>
        {ticket.status === 'blocked' ? (
          <p className="panel-blocked">
            <strong>Blocked:</strong> {visibleText(ticket.reason)}
          </p>
        ) : null}
        {ticket.description === '' ? (
          <p className="panel-none">No description.</p>
        ) : (
          <p className="panel-description">{ticket.description}</p>
        )}
        {ticket.status === 'in_progress' || ticket.status === 'in_qa' ? (
          <>
            <RunNow runId={ticket.run_id} />
            <p>
              <Link className="panel-link" to="/runs/$runId" params={{ runId: ticket.run_id }}>
                Watch the run
              </Link>
            </p>
          </>
        ) : null}
        <ReviewSection ticket={ticket} />
        <section className="panel-section" aria-labelledby="panel-history">
          <h3 id="panel-history" className="panel-section-title">
            History
          </h3>
          <History ticket={ticket} boardTickets={boardTickets} />
        </section>
      </div>
      <div className="panel-side">
        <Details ticket={ticket} />
        <section className="panel-section" aria-labelledby="panel-dependencies">
          <h3 id="panel-dependencies" className="panel-section-title">
            Dependencies
          </h3>
          <LinkedTickets
            label="Waits for"
            none="It waits for no other ticket."
            linked={blockersOf(ticket, boardTickets)}
          />
          <LinkedTickets label="Blocks" none="No ticket waits for it." linked={dependents} />
        </section>
      </div>
    </div>
  );
}

/**
 * A ticket's detail, in a modal panel over its project's board, at a URL of its own. Escape and
 * Close go back to the board, which returns focus to the ticket's card.
 */
export function TicketPanel() {
  const { organization } = workspace.useRouteContext();
  const { projectId, ticketId } = panelRoute.useParams();
  const { api } = useRouteContext({ from: '__root__' });
  const navigate = useNavigate();
  const dialog = useRef<HTMLDialogElement>(null);
  const ticket = useQuery(ticketQuery(api, organization.id, projectId, ticketId));

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
    };
  }, []);

  const shown = ticket.data ?? undefined;
  const backToBoard = () => {
    void navigate({ to: '/projects/$projectId', params: { projectId } });
  };

  return (
    <dialog
      ref={dialog}
      className="panel"
      aria-labelledby="panel-heading"
      onCancel={(event) => {
        // Escape: go back through the router, which unmounts and closes the panel.
        event.preventDefault();
        backToBoard();
      }}
    >
      <div className="panel-bar">
        <span id="panel-heading" className="visually-hidden">
          {shown === undefined ? 'Ticket' : `${shown.key} ${shown.title}`}
        </span>
        <span className="panel-bar-label mono">{shown?.key ?? 'Ticket'}</span>
        <button type="button" className="panel-button" onClick={backToBoard}>
          Close
        </button>
      </div>
      <div className="panel-body">
        {ticket.isPending ? (
          <Skeleton label="Loading ticket…" />
        ) : ticket.isError ? (
          <p className="panel-none" role="alert">
            The ticket couldn’t be loaded. Close the panel and try again.
          </p>
        ) : ticket.data === null ? (
          <PanelHeading key={`missing-${ticketId}`}>This ticket doesn’t exist</PanelHeading>
        ) : (
          <TicketDetail ticket={ticket.data} />
        )}
      </div>
    </dialog>
  );
}
