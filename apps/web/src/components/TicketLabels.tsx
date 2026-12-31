import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import type { Ticket } from '../api.ts';
import { showTicket } from '../ticket-cache.ts';
import { writeToSend, type SentWrite } from '../ticket-form.ts';
import { checkLabel, projectLabels, refusalOfLabel } from '../ticket-labels.ts';
import './CreateProjectDialog.css';
import './TicketForms.css';

/** A ticket's labels, which can change in any state of the ticket: agents never see them. */
export function TicketLabels({
  organizationId,
  ticket,
  boardTickets,
}: {
  readonly organizationId: string;
  readonly ticket: Ticket;
  readonly boardTickets: readonly Ticket[];
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const sent = useRef<SentWrite>(undefined);
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const { id: ticketId, project_id: projectId } = ticket;

  const changeLabel = useMutation({
    mutationFn: (change: { readonly kind: 'add' | 'remove'; readonly label: string }) => {
      sent.current = writeToSend(sent.current, [ticketId, change], () =>
        globalThis.crypto.randomUUID(),
      );
      const place = { organizationId, projectId, ticketId };
      return api.changeLabel(place, change.kind, change.label, sent.current.key);
    },
    onSuccess: (answer, change) => {
      // Answered, so the same change made again later is a new one.
      sent.current = undefined;
      if (answer.kind === 'refused') {
        setError(refusalOfLabel(answer));
        return;
      }
      if (change.kind === 'add') {
        setLabel('');
      }
      showTicket(queryClient, api, { organizationId, projectId }, answer.value);
      input.current?.focus();
    },
    onError: () => {
      setError('The label couldn’t be changed. Check your connection and try again.');
    },
  });

  function change(kind: 'add' | 'remove', name: string) {
    if (!changeLabel.isPending) {
      setError(undefined);
      changeLabel.mutate({ kind, label: name });
    }
  }

  function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = label.trim();
    const problem = checkLabel(name);
    if (problem === undefined) {
      change('add', name);
    } else {
      setError(problem);
      input.current?.focus();
    }
  }

  return (
    <section className="panel-section" aria-labelledby={`${ids}-heading`}>
      <h3 id={`${ids}-heading`} className="panel-section-title">
        Labels
      </h3>
      {ticket.labels.length === 0 ? (
        <p className="panel-none">No labels.</p>
      ) : (
        <ul className="ticket-labels">
          {ticket.labels.map((name) => (
            <li key={name}>
              <span>{name}</span>
              <button
                type="button"
                className="ticket-small-button"
                onClick={() => {
                  change('remove', name);
                }}
              >
                Remove<span className="visually-hidden"> {name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="project-field" noValidate onSubmit={add}>
        <label htmlFor={`${ids}-label`}>New label</label>
        <div className="ticket-row">
          <input
            ref={input}
            id={`${ids}-label`}
            className="project-input"
            type="text"
            value={label}
            autoComplete="off"
            list={`${ids}-known`}
            aria-invalid={error === undefined ? undefined : true}
            aria-describedby={error === undefined ? undefined : `${ids}-error`}
            onChange={(event) => {
              setLabel(event.target.value);
            }}
          />
          <datalist id={`${ids}-known`}>
            {projectLabels(boardTickets)
              .filter((name) => !ticket.labels.includes(name))
              .map((name) => (
                <option key={name} value={name} />
              ))}
          </datalist>
          <button type="submit" className="project-secondary">
            Add label
          </button>
        </div>
        {error === undefined ? null : (
          <span id={`${ids}-error`} className="project-field-error" role="alert">
            {error}
          </span>
        )}
      </form>
    </section>
  );
}
