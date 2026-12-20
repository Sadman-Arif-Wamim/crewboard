import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { Brief, NewBrief } from '../api.ts';
import {
  briefsQueryKey,
  checkBrief,
  maxBriefTextLength,
  maxBriefTitleLength,
  refusalOfSubmit,
  type BriefFieldErrors,
} from '../briefs.ts';
import './Briefs.css';
import './CreateProjectDialog.css';
import { Spinner } from './Spinner.tsx';

/**
 * A modal dialog that asks the planner for a plan. The same brief, sent again after a failure,
 * keeps its Idempotency-Key, so the server answers the first attempt instead of planning twice.
 */
export function BriefDialog({
  organizationId,
  projectId,
  isOpen,
  onClose,
  onSubmitted,
}: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onSubmitted: (brief: Brief) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const dialog = useRef<HTMLDialogElement>(null);
  const ids = useId();
  const sent = useRef<{ readonly brief: string; readonly key: string } | undefined>(undefined);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [fieldErrors, setFieldErrors] = useState<BriefFieldErrors>({});
  const [formError, setFormError] = useState<string | undefined>(undefined);

  const submit = useMutation({
    mutationFn: (brief: NewBrief) => {
      const fingerprint = JSON.stringify(brief);
      if (sent.current?.brief !== fingerprint) {
        sent.current = { brief: fingerprint, key: globalThis.crypto.randomUUID() };
      }
      return api.submitBrief(organizationId, projectId, brief, sent.current.key);
    },
    onSuccess: async (answer) => {
      if (answer.kind === 'refused') {
        const refusal = refusalOfSubmit(answer);
        if ('field' in refusal) {
          setFieldErrors({ [refusal.field]: refusal.message });
        } else {
          setFormError(refusal.message);
        }
        return;
      }
      sent.current = undefined;
      await queryClient.invalidateQueries({ queryKey: briefsQueryKey(organizationId, projectId) });
      onSubmitted(answer.value);
    },
    onError: () => {
      setFormError('The brief couldn’t be submitted. Check your connection and try again.');
    },
  });

  useEffect(() => {
    const element = dialog.current;
    if (element === null) {
      return;
    }
    if (isOpen && !element.open) {
      setTitle('');
      setText('');
      setFieldErrors({});
      setFormError(undefined);
      sent.current = undefined;
      element.showModal();
    } else if (!isOpen && element.open) {
      element.close();
    }
  }, [isOpen]);

  function send(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const brief = { title: title.trim(), text: text.trim() };
    const errors = checkBrief(brief);
    setFieldErrors(errors);
    setFormError(undefined);
    if (Object.keys(errors).length > 0) {
      document.getElementById(`${ids}-${errors.title === undefined ? 'text' : 'title'}`)?.focus();
      return;
    }
    submit.mutate(brief);
  }

  const errorId = (field: 'title' | 'text') =>
    fieldErrors[field] === undefined ? undefined : `${ids}-${field}-error`;

  return (
    <dialog
      ref={dialog}
      className="project-dialog"
      aria-labelledby={`${ids}-heading`}
      onClose={onClose}
    >
      <form className="project-form" noValidate onSubmit={send}>
        <h2 id={`${ids}-heading`} className="project-dialog-title">
          New brief
        </h2>
        <p className="project-hint">
          Describe what you want. A planner agent reads the repository and proposes tickets for you
          to approve.
        </p>
        {formError === undefined ? null : (
          <p className="project-alert" role="alert">
            {formError}
          </p>
        )}
        <div className="project-field">
          <label htmlFor={`${ids}-title`}>Title</label>
          <input
            id={`${ids}-title`}
            className="project-input"
            type="text"
            value={title}
            maxLength={maxBriefTitleLength * 2}
            autoComplete="off"
            aria-invalid={fieldErrors.title === undefined ? undefined : true}
            aria-describedby={errorId('title')}
            onChange={(event) => {
              setTitle(event.target.value);
            }}
          />
          {fieldErrors.title === undefined ? null : (
            <span id={`${ids}-title-error`} className="project-field-error">
              {fieldErrors.title}
            </span>
          )}
        </div>
        <div className="project-field">
          <label htmlFor={`${ids}-text`}>What should be built?</label>
          <textarea
            id={`${ids}-text`}
            className="project-input brief-text-input"
            rows={8}
            value={text}
            maxLength={maxBriefTextLength * 2}
            aria-invalid={fieldErrors.text === undefined ? undefined : true}
            aria-describedby={errorId('text')}
            onChange={(event) => {
              setText(event.target.value);
            }}
          />
          {fieldErrors.text === undefined ? null : (
            <span id={`${ids}-text-error`} className="project-field-error">
              {fieldErrors.text}
            </span>
          )}
        </div>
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
          <button type="submit" className="project-primary" disabled={submit.isPending}>
            {submit.isPending ? <Spinner /> : null}
            {submit.isPending ? 'Submitting…' : 'Submit brief'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
