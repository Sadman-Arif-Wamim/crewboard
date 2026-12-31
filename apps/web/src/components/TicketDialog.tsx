import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { Ticket, TicketFields } from '../api.ts';
import { showTicket } from '../ticket-cache.ts';
import {
  checkTicket,
  emptyTicketForm,
  fieldsOf,
  formOf,
  lanes,
  maxCriteria,
  maxCriterionLength,
  missingBeforeReady,
  refusalOfTicket,
  ticketFieldOrder,
  writeToSend,
  type SentWrite,
  type TicketField,
  type TicketFieldErrors,
  type TicketForm,
} from '../ticket-form.ts';
import { BlockerFields } from './BlockerFields.tsx';
import './CreateProjectDialog.css';
import { MissingBeforeReady } from './MissingBeforeReady.tsx';
import { Spinner } from './Spinner.tsx';
import './TicketForms.css';

/**
 * A modal dialog that writes a ticket: a new draft, or `ticket`, a draft as it was when the dialog
 * opened. If somebody changes it meanwhile, the server refuses the edit. The person is told, keeps
 * their text, and chooses when to load the new version.
 */
export function TicketDialog({
  organizationId,
  projectId,
  ticket,
  isOpen,
  onClose,
  onSaved,
}: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly ticket?: Ticket | undefined;
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onSaved: (ticket: Ticket) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const dialog = useRef<HTMLDialogElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const ids = useId();
  const sent = useRef<SentWrite>(undefined);
  /** The draft being edited, at the revision the form was filled from. */
  const [base, setBase] = useState<Ticket | undefined>(undefined);
  const [form, setForm] = useState<TicketForm>(emptyTicketForm);
  const [fieldErrors, setFieldErrors] = useState<TicketFieldErrors>({});
  const [formError, setFormError] = useState<string | undefined>(undefined);
  const [isOutdated, setIsOutdated] = useState(false);

  function fill(from: Ticket | undefined) {
    setBase(from);
    setForm(from === undefined ? emptyTicketForm : formOf(from));
    setFieldErrors({});
    setFormError(undefined);
    setIsOutdated(false);
    sent.current = undefined;
  }

  const save = useMutation({
    mutationFn: (fields: TicketFields) => {
      const what = [base?.id, base?.revision, fields];
      sent.current = writeToSend(sent.current, what, () => globalThis.crypto.randomUUID());
      const { key } = sent.current;
      return base === undefined
        ? api.createTicket(organizationId, projectId, fields, key)
        : api.editTicket(
            { organizationId, projectId, ticketId: base.id },
            base.revision,
            fields,
            key,
          );
    },
    onSuccess: (answer) => {
      if (answer.kind === 'refused') {
        const refusal = refusalOfTicket(answer);
        if (refusal.kind === 'field') {
          setFieldErrors({ [refusal.field]: refusal.message });
          document.getElementById(`${ids}-${refusal.field}`)?.focus();
        } else {
          setFormError(refusal.message);
          setIsOutdated(refusal.kind === 'changed');
        }
        return;
      }
      sent.current = undefined;
      showTicket(queryClient, api, { organizationId, projectId }, answer.value);
      onSaved(answer.value);
    },
    onError: () => {
      setFormError('The ticket couldn’t be saved. Check your connection and try again.');
    },
  });

  const loadNew = useMutation({
    mutationFn: (ticketId: string) => api.ticket(organizationId, projectId, ticketId),
    onSuccess: (current) => {
      if (current?.status !== 'draft') {
        setIsOutdated(false);
        setFormError('This ticket is no longer a draft, so its text can’t be changed.');
        return;
      }
      showTicket(queryClient, api, { organizationId, projectId }, current);
      fill(current);
      titleInput.current?.focus();
    },
    onError: () => {
      setFormError('The new version couldn’t be loaded. Your text is still here. Try again.');
    },
  });

  useEffect(() => {
    const element = dialog.current;
    if (element === null) {
      return;
    }
    if (isOpen && !element.open) {
      fill(ticket);
      element.showModal();
    } else if (!isOpen && element.open) {
      element.close();
    }
    // Only opening it fills the form: a change of `ticket` while it is open must not replace what
    // the person typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const fields = fieldsOf(form);

  function send(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (save.isPending) {
      return;
    }
    const errors = checkTicket(fields);
    setFieldErrors(errors);
    setFormError(undefined);
    setIsOutdated(false);
    const wrong = ticketFieldOrder.find((field) => errors[field] !== undefined);
    if (wrong !== undefined) {
      document.getElementById(`${ids}-${wrong}`)?.focus();
      return;
    }
    save.mutate(fields);
  }

  const change = (part: Partial<TicketForm>) => {
    setForm((current) => ({ ...current, ...part }));
  };
  /** What ties a field to its error, and to its hint if it has one. */
  const described = (field: TicketField, hint?: string) => {
    const error = fieldErrors[field] === undefined ? undefined : `${ids}-${field}-error`;
    const by = [hint, error].filter((id) => id !== undefined).join(' ');
    return {
      'aria-invalid': error === undefined ? undefined : true,
      'aria-describedby': by === '' ? undefined : by,
    };
  };
  const errorOf = (field: TicketField) =>
    fieldErrors[field] === undefined ? null : (
      <span id={`${ids}-${field}-error`} className="project-field-error">
        {fieldErrors[field]}
      </span>
    );

  return (
    <dialog
      ref={dialog}
      className="project-dialog ticket-dialog"
      aria-labelledby={`${ids}-heading`}
      onClose={onClose}
    >
      <form className="project-form" noValidate onSubmit={send}>
        <h2 id={`${ids}-heading`} className="project-dialog-title">
          {base === undefined ? 'New ticket' : `Edit ${base.key}`}
        </h2>
        <p className="project-hint">
          It stays a draft until you mark it Ready: no agent starts on it before that.
        </p>
        {formError === undefined ? null : (
          <div className="project-alert ticket-conflict" role="alert">
            <span>{formError}</span>
            {isOutdated && base !== undefined ? (
              <button
                type="button"
                className="ticket-small-button"
                onClick={() => {
                  loadNew.mutate(base.id);
                }}
              >
                Load the new version
              </button>
            ) : null}
          </div>
        )}
        <div className="project-field">
          <label htmlFor={`${ids}-title`}>Title</label>
          <input
            ref={titleInput}
            id={`${ids}-title`}
            className="project-input"
            type="text"
            value={form.title}
            autoComplete="off"
            {...described('title')}
            onChange={(event) => {
              change({ title: event.target.value });
            }}
          />
          {errorOf('title')}
        </div>
        <div className="project-field">
          <label htmlFor={`${ids}-description`}>Description</label>
          <textarea
            id={`${ids}-description`}
            className="project-input ticket-text-input"
            rows={6}
            value={form.description}
            {...described('description')}
            onChange={(event) => {
              change({ description: event.target.value });
            }}
          />
          {errorOf('description')}
        </div>
        <div className="project-field">
          <label htmlFor={`${ids}-criteria`}>Acceptance criteria</label>
          <textarea
            id={`${ids}-criteria`}
            className="project-input ticket-text-input"
            rows={4}
            value={form.criteria}
            {...described('criteria', `${ids}-criteria-hint`)}
            onChange={(event) => {
              change({ criteria: event.target.value });
            }}
          />
          <span id={`${ids}-criteria-hint`} className="project-hint">
            One on each line: up to {maxCriteria}, each up to {maxCriterionLength} characters.
          </span>
          {errorOf('criteria')}
        </div>
        <div className="project-field">
          <label htmlFor={`${ids}-lane`}>Lane</label>
          <select
            id={`${ids}-lane`}
            className="project-input"
            value={form.lane}
            onChange={(event) => {
              const lane = lanes.find((candidate) => candidate === event.target.value);
              if (lane !== undefined) {
                change({ lane });
              }
            }}
          >
            {lanes.map((lane) => (
              <option key={lane}>{lane}</option>
            ))}
          </select>
        </div>
        <BlockerFields
          {...{ organizationId, projectId }}
          ticketId={base?.id}
          selectId={`${ids}-blockers`}
          chosen={form.blockerIds}
          described={described('blockers')}
          onChange={(blockerIds) => {
            change({ blockerIds });
          }}
        />
        {errorOf('blockers')}
        <MissingBeforeReady missing={missingBeforeReady(fields)} />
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
          <button type="submit" className="project-primary" disabled={save.isPending}>
            {save.isPending ? <Spinner /> : null}
            {save.isPending ? 'Saving…' : base === undefined ? 'Create draft' : 'Save changes'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
