import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import type { Ticket } from '../api.ts';
import { showTicket } from '../ticket-cache.ts';
import { ticketQuery } from '../ticket-detail.ts';
import { missingBeforeReady, refusalOfReady, writeToSend, type SentWrite } from '../ticket-form.ts';
import './CreateProjectDialog.css';
import { MissingBeforeReady } from './MissingBeforeReady.tsx';
import { Spinner } from './Spinner.tsx';

/**
 * Asks before a draft is marked Ready, because its text cannot change after that. It sends the revision
 * the person saw when they opened it, so text somebody changed meanwhile is never started unseen.
 */
export function ReadyDialog({
  organizationId,
  ticket,
  startsOnce,
  isOpen,
  onClose,
}: {
  readonly organizationId: string;
  readonly ticket: Ticket;
  /** What has to happen before it starts, in words; undefined if it starts at once. */
  readonly startsOnce: string | undefined;
  readonly isOpen: boolean;
  readonly onClose: () => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const sent = useRef<SentWrite>(undefined);
  const [seen, setSeen] = useState(ticket);
  const [error, setError] = useState<string | undefined>(undefined);
  const projectId = seen.project_id;

  const markReady = useMutation({
    mutationFn: ({ id, revision }: Ticket) => {
      sent.current = writeToSend(sent.current, [id, revision], () =>
        globalThis.crypto.randomUUID(),
      );
      const place = { organizationId, projectId, ticketId: id };
      return api.markTicketReady(place, revision, sent.current.key);
    },
    onSuccess: async (answer) => {
      if (answer.kind === 'refused') {
        setError(refusalOfReady(answer));
        // The panel behind it shows what changed.
        await queryClient.invalidateQueries({
          queryKey: ticketQuery(api, organizationId, projectId, seen.id).queryKey,
        });
        return;
      }
      showTicket(queryClient, api, { organizationId, projectId }, answer.value);
      onClose();
    },
    onError: () => {
      setError('The ticket couldn’t be marked Ready. Check your connection and try again.');
    },
  });

  useEffect(() => {
    const element = dialog.current;
    if (element === null) {
      return;
    }
    if (isOpen && !element.open) {
      setSeen(ticket);
      setError(undefined);
      sent.current = undefined;
      element.showModal();
    } else if (!isOpen && element.open) {
      element.close();
    }
    // Only opening it takes the ticket: a change while it is open must be refused, not started.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  return (
    <dialog ref={dialog} className="project-dialog" aria-labelledby={headingId} onClose={onClose}>
      <div className="project-form">
        <h2 id={headingId} className="project-dialog-title">
          Mark {seen.key} Ready?
        </h2>
        <p>
          {startsOnce === undefined
            ? 'Agents start on it at once.'
            : `Agents start on it once ${startsOnce}.`}{' '}
          After this, its title, description, lane and acceptance criteria can’t be changed.
        </p>
        <MissingBeforeReady
          missing={missingBeforeReady({
            ...{ title: seen.title, description: seen.description },
            acceptanceCriteria: seen.acceptance_criteria,
          })}
        />
        {error === undefined ? null : (
          <p className="project-alert" role="alert">
            {error}
          </p>
        )}
        <div className="project-actions">
          <button
            type="button"
            className="project-secondary"
            onClick={() => {
              dialog.current?.close();
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="project-primary"
            disabled={markReady.isPending}
            onClick={() => {
              setError(undefined);
              markReady.mutate(seen);
            }}
          >
            {markReady.isPending ? <Spinner /> : null}
            {markReady.isPending ? 'Marking it Ready…' : 'Mark Ready'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
