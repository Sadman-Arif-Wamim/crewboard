import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Link, getRouteApi, useMatch, useNavigate, useRouteContext } from '@tanstack/react-router';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { isSignedOutError, type Ticket } from '../api.ts';
import {
  boardColumns,
  cardAt,
  firstCard,
  nextCard,
  positionOf,
  ticketsQuery,
  type BoardCard,
  type BoardColumn,
} from '../board.ts';
import { hasLabels } from '../board-filter.ts';
import { projectLabels } from '../ticket-labels.ts';
import './Board.css';
import { EmptyState } from './EmptyState.tsx';
import { BoardIcon } from './icons.tsx';
import { LabelFilter } from './LabelFilter.tsx';
import { Skeleton } from './Skeleton.tsx';
import { TicketDialog } from './TicketDialog.tsx';
import { useCardMotion } from './use-card-motion.ts';
import { useLiveBoard } from './use-live-board.ts';

const projectRoute = getRouteApi('/_signed-in/_workspace/projects/$projectId');

/** The ticket whose panel is open over the board, if one is. */
function useOpenTicketId(): string | undefined {
  const panel = useMatch({
    from: '/_signed-in/_workspace/projects/$projectId/tickets/$ticketId',
    shouldThrow: false,
  });
  return panel?.params.ticketId;
}

/**
 * A project's tickets, one column per state, kept current by the live feed. A polite live region
 * says where cards moved; it is always in the page, so screen readers notice it change.
 */
export function Board({
  organizationId,
  projectId,
  projectName,
}: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly projectName: string;
}) {
  const { api } = useRouteContext({ from: '__root__' });
  const tickets = useQuery(ticketsQuery(api, organizationId, projectId));
  const navigate = useNavigate();
  const { label } = projectRoute.useSearch();
  const chosen = useMemo(() => label ?? [], [label]);
  const isShown = useMemo(() => hasLabels(chosen), [chosen]);
  const all = useMemo(() => tickets.data ?? [], [tickets.data]);
  const columns = useMemo(() => boardColumns(all, isShown), [all, isShown]);
  const announcement = useLiveBoard(organizationId, projectId, tickets, isShown);
  const [isWriting, setIsWriting] = useState(false);
  const newTicket = (className: string) => (
    <button
      type="button"
      className={className}
      onClick={() => {
        setIsWriting(true);
      }}
    >
      New ticket
    </button>
  );
  return (
    <>
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
      {all.length === 0 ? null : (
        <div className="board-bar">
          <LabelFilter
            projectId={projectId}
            labels={projectLabels(all)}
            chosen={chosen}
            hidden={all.filter((ticket) => !isShown(ticket)).length}
          />
          {newTicket('board-new')}
        </div>
      )}
      <BoardBody
        tickets={tickets}
        columns={columns}
        projectName={projectName}
        newTicket={newTicket('empty-button')}
      />
      <TicketDialog
        organizationId={organizationId}
        projectId={projectId}
        isOpen={isWriting}
        onClose={() => {
          setIsWriting(false);
        }}
        onSaved={(ticket) => {
          setIsWriting(false);
          void navigate({
            to: '/projects/$projectId/tickets/$ticketId',
            params: { projectId, ticketId: ticket.id },
            search: true,
          });
        }}
      />
    </>
  );
}

function BoardBody({
  tickets,
  columns,
  projectName,
  newTicket,
}: {
  readonly tickets: UseQueryResult<readonly Ticket[]>;
  readonly columns: readonly BoardColumn[];
  readonly projectName: string;
  readonly newTicket: ReactNode;
}) {
  // A session that ended is on its way to sign-in (useLiveBoard): there is nothing to retry.
  if (tickets.isError && !isSignedOutError(tickets.error)) {
    return (
      <div className="board-message" role="alert">
        <p>The tickets couldn’t be loaded.</p>
        <button
          type="button"
          className="board-retry"
          onClick={() => {
            void tickets.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  if (tickets.data === undefined) {
    return <Skeleton shape="board" label="Loading tickets…" />;
  }
  if (tickets.data.length === 0) {
    return (
      <EmptyState icon={<BoardIcon />} title="No tickets yet" action={newTicket}>
        Send a brief above and a planner proposes tickets for {projectName}, or write one yourself.
      </EmptyState>
    );
  }
  return <Columns columns={columns} />;
}

/**
 * The columns, as one Tab stop: the arrow keys, Home and End move between cards (a roving
 * tabindex), so a long board doesn't take a Tab press per card.
 */
function Columns({ columns }: { readonly columns: readonly BoardColumn[] }) {
  const hintId = useId();
  const cards = useRef(new Map<string, HTMLElement>());
  const [activeId, setActiveId] = useState<string>();
  const focused = useRef<string>(undefined);
  const board = useRef<HTMLElement>(null);
  const container = useRef<HTMLDivElement>(null);
  useCardMotion({ columns, container, cards, focused });
  // A card that left the board, or none chosen yet, gives the Tab stop to the first card.
  const active =
    (activeId === undefined ? undefined : positionOf(columns, activeId)) ?? firstCard(columns);
  const activeCard = active === undefined ? undefined : cardAt(columns, active);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const from = event.target instanceof HTMLElement ? event.target.dataset['ticketId'] : undefined;
    const at = from === undefined ? undefined : positionOf(columns, from);
    const to = at === undefined ? undefined : nextCard(columns, at, event.key);
    const card = to === undefined ? undefined : cardAt(columns, to);
    if (card === undefined) {
      return;
    }
    event.preventDefault();
    setActiveId(card.id);
    cards.current.get(card.id)?.focus();
  }

  // When the panel closes, by Escape, Close or the browser's Back, focus returns to the card of
  // the ticket it showed rather than to the page. Focusing the card makes it the Tab stop too.
  const openTicketId = useOpenTicketId();
  const lastOpen = useRef<string>(undefined);
  useEffect(() => {
    const closed = lastOpen.current;
    lastOpen.current = openTicketId;
    if (openTicketId === undefined && closed !== undefined) {
      // The filter may hide its card: focus then goes to the board, not to the top of the page.
      (cards.current.get(closed) ?? board.current)?.focus();
    }
  }, [openTicketId]);

  return (
    <section
      ref={board}
      tabIndex={-1}
      className="board"
      aria-label="Board"
      aria-describedby={hintId}
    >
      <p id={hintId} className="visually-hidden">
        Use the arrow keys to move between cards and columns, and Home and End to go to the first
        and last card of a column.
      </p>
      {/* Keys bubble up from the cards; the box itself is not interactive. */}
      <div
        ref={container}
        className="board-columns"
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          focused.current =
            event.target instanceof HTMLElement ? event.target.dataset['ticketId'] : undefined;
        }}
        onBlur={(event) => {
          const left: Element = event.target;
          // A card moving to another column is removed; only a focus that really left is forgotten.
          if (event.relatedTarget === null) {
            queueMicrotask(() => {
              if (left.isConnected) {
                focused.current = undefined;
              }
            });
          }
        }}
      >
        {columns.map((column) => (
          <Column
            key={column.status}
            column={column}
            activeId={activeCard?.id}
            onFocusCard={setActiveId}
            cardRef={(id, element) => {
              if (element === null) {
                cards.current.delete(id);
              } else {
                cards.current.set(id, element);
              }
            }}
          />
        ))}
      </div>
    </section>
  );
}

function Column({
  column,
  activeId,
  onFocusCard,
  cardRef,
}: {
  readonly column: BoardColumn;
  readonly activeId: string | undefined;
  readonly onFocusCard: (id: string) => void;
  readonly cardRef: (id: string, element: HTMLElement | null) => void;
}) {
  const headingId = useId();
  const count = column.cards.length;
  return (
    <section className="board-column" aria-labelledby={headingId}>
      <h2 id={headingId} className="board-column-head">
        <span className={`board-dot board-dot-${column.tone}`} aria-hidden="true" />
        {/* The space keeps the name and count apart for screen readers; the gap lays them out. */}
        <span className="board-column-name">{column.name}</span>{' '}
        <span className="board-column-count">
          {count}
          <span className="visually-hidden">{count === 1 ? ' ticket' : ' tickets'}</span>
        </span>
      </h2>
      {count === 0 ? (
        <p className="board-empty">No tickets</p>
      ) : (
        <ol className="board-cards">
          {column.cards.map((card) => (
            <li key={card.id}>
              <Card
                card={card}
                isTabStop={card.id === activeId}
                onFocus={() => {
                  onFocusCard(card.id);
                }}
                cardRef={(element) => {
                  cardRef(card.id, element);
                }}
              />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/**
 * A ticket on the board, under its key. Only its title is the link to its panel, so the link's name
 * is the text it shows; the key is part of its description. CSS stretches its click area over the
 * whole card. The link is what the arrow keys move between.
 */
function Card({
  card,
  isTabStop,
  onFocus,
  cardRef,
}: {
  readonly card: BoardCard;
  readonly isTabStop: boolean;
  readonly onFocus: () => void;
  readonly cardRef: (element: HTMLElement | null) => void;
}) {
  const id = useId();
  const { projectId } = projectRoute.useParams();
  const described = [
    `${id}-key`,
    `${id}-facts`,
    ...(card.blockedBecause === undefined ? [] : [`${id}-blocked`]),
    ...(card.run === undefined ? [] : [`${id}-run`]),
  ];
  return (
    <article
      className={card.needsYou ? 'board-card board-card-needs-you' : 'board-card'}
      aria-labelledby={`${id}-title`}
    >
      <h3 id={`${id}-title`} className="board-card-title">
        <span id={`${id}-key`} className="board-card-key mono">
          {card.key}
        </span>{' '}
        <Link
          ref={cardRef}
          to="/projects/$projectId/tickets/$ticketId"
          params={{ projectId, ticketId: card.id }}
          // The panel keeps the board's filter.
          search
          className="board-card-link"
          tabIndex={isTabStop ? 0 : -1}
          data-ticket-id={card.id}
          aria-describedby={described.join(' ')}
          onFocus={onFocus}
        >
          {card.title}
        </Link>
      </h3>
      <p id={`${id}-facts`} className="board-card-facts">
        <span className="board-lane">
          <span className="visually-hidden">Lane: </span>
          {card.lane}
        </span>
        {card.labels.map((label) => (
          <span key={label} className="board-label">
            <span className="visually-hidden">Label: </span>
            {label}
          </span>
        ))}
        {card.needsYou ? <span className="board-needs-you">Needs your review</span> : null}
        {card.openBlockers === 0 ? null : (
          <span className="board-waits">Waits for {card.openBlockers}</span>
        )}
      </p>
      {card.blockedBecause === undefined ? null : (
        <p id={`${id}-blocked`} className="board-blocked">
          {card.blockedBecause}
        </p>
      )}
      {card.run === undefined ? null : (
        <p id={`${id}-run`} className="board-run">
          <span
            className={card.waiting === undefined ? 'board-run-dot' : 'board-run-dot-waiting'}
            aria-hidden="true"
          />
          <span>
            {card.run}
            {card.waiting === undefined ? null : (
              <span className="board-run-waiting"> {card.waiting}</span>
            )}
          </span>
        </p>
      )}
    </article>
  );
}
