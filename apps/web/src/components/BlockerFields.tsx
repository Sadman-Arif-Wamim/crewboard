import { useQuery } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { ticketsQuery } from '../board.ts';
import './CreateProjectDialog.css';
import './TicketForms.css';

/** The tickets this one waits for: a list to remove from, and a menu of the board's others. */
export function BlockerFields({
  organizationId,
  projectId,
  ticketId,
  selectId,
  chosen,
  described,
  onChange,
}: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly ticketId: string | undefined;
  readonly selectId: string;
  readonly chosen: readonly string[];
  readonly described: {
    readonly 'aria-invalid': boolean | undefined;
    readonly 'aria-describedby': string | undefined;
  };
  readonly onChange: (blockerIds: readonly string[]) => void;
}) {
  const { api } = useRouteContext({ from: '__root__' });
  const tickets = useQuery(ticketsQuery(api, organizationId, projectId)).data ?? [];
  const select = useRef<HTMLSelectElement>(null);
  const [picked, setPicked] = useState('');
  // A ticket that is done holds nothing back.
  const offered = tickets.filter(
    ({ id, status }) => id !== ticketId && status !== 'done' && !chosen.includes(id),
  );
  const nameOf = (id: string) => {
    const blocker = tickets.find((candidate) => candidate.id === id);
    return blocker === undefined ? undefined : { key: blocker.key, title: blocker.title };
  };
  return (
    <div className="project-field">
      <label htmlFor={selectId}>Waits for</label>
      {chosen.length === 0 ? null : (
        <ul className="ticket-links" aria-label="Tickets it waits for">
          {chosen.map((id) => {
            const name = nameOf(id);
            return (
              <li key={id}>
                <span>
                  {name === undefined ? 'A ticket not on this board' : `${name.key} ${name.title}`}
                </span>
                <button
                  type="button"
                  className="ticket-small-button"
                  onClick={() => {
                    onChange(chosen.filter((other) => other !== id));
                    select.current?.focus();
                  }}
                >
                  Remove<span className="visually-hidden"> {name?.key ?? 'that ticket'}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="ticket-row">
        <select
          ref={select}
          id={selectId}
          className="project-input"
          value={offered.some(({ id }) => id === picked) ? picked : ''}
          {...described}
          onChange={(event) => {
            setPicked(event.target.value);
          }}
        >
          <option value="">Choose a ticket…</option>
          {offered.map(({ id, key, title }) => (
            <option key={id} value={id}>
              {`${key} ${title}`}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="project-secondary"
          onClick={() => {
            if (offered.some(({ id }) => id === picked)) {
              onChange([...chosen, picked]);
              setPicked('');
            } else {
              select.current?.focus();
            }
          }}
        >
          Add blocker
        </button>
      </div>
    </div>
  );
}
