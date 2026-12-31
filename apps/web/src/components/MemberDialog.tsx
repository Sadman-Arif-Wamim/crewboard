import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { Runner } from '../api.ts';
import { joinedOn, type MemberChange } from '../member-words.ts';
import { roleLabel } from '../organization.ts';
import { visibleText } from '../review.ts';
import './RunnerDialogs.css';
import { Spinner } from './Spinner.tsx';

/** What a dialog is called, and what its button does, by the change it asks about. */
function wordsOf(change: MemberChange, organizationName: string) {
  switch (change.kind) {
    case 'role':
      return change.to === 'admin'
        ? { title: 'Make admin', button: 'Make admin', busy: 'Saving…', isDanger: false }
        : { title: 'Make member', button: 'Make member', busy: 'Saving…', isDanger: false };
    case 'remove':
      return {
        title: 'Remove member',
        button: 'Remove member',
        busy: 'Removing…',
        isDanger: true,
      };
    case 'leave':
      return {
        title: `Leave ${visibleText(organizationName)}`,
        button: 'Leave organization',
        busy: 'Leaving…',
        isDanger: true,
      };
  }
}

/** What the change does, in a sentence or two. */
function Consequence({ change }: { readonly change: MemberChange }) {
  const name = <strong>{visibleText(change.member.display_name)}</strong>;
  if (change.kind === 'leave') {
    return (
      <>
        You will no longer see its projects. Only its admins can let you back in. What you did here
        stays, with your name.
      </>
    );
  }
  if (change.kind === 'remove') {
    return (
      <>
        {name} ({roleLabel(change.member.role)}, joined {joinedOn(change.member.joined_at)}) loses
        access at their next request. What they did here stays, with their name.
      </>
    );
  }
  if (change.to === 'admin') {
    return (
      <>{name} will be able to approve and revoke runners, choose engines, and manage members.</>
    );
  }
  return change.isSelf ? (
    <>
      You will no longer be able to manage runners, engines or members. Another admin can make you
      an admin again.
    </>
  ) : (
    <>{name} will no longer be able to manage runners, engines or members.</>
  );
}

/** Which runners the person leaving approved: they stay, since they belong to the organization. */
function RunnersThatStay({
  change,
  runners,
}: {
  readonly change: MemberChange;
  readonly runners: readonly Runner[] | undefined;
}) {
  if (change.kind === 'role') {
    return null;
  }
  const who = change.kind === 'leave' ? 'you' : 'they';
  const approved = runners?.filter((runner) => runner.approved_by === change.member.id);
  if (approved?.length === 0) {
    return null;
  }
  return (
    <div className="runner-warning">
      <p>
        {approved === undefined
          ? `Any runner ${who} approved stays paired and keeps working.`
          : `These runners, which ${who} approved, stay paired and keep working:`}
      </p>
      {approved === undefined ? null : (
        <ul>
          {approved.map((runner) => (
            <li key={runner.id} className="runner-dialog-name">
              <strong>{visibleText(runner.name)}</strong>
            </li>
          ))}
        </ul>
      )}
      <p>
        An admin can revoke them on <Link to="/agents">Agents and runs</Link>.
      </p>
    </div>
  );
}

/**
 * A modal dialog that asks before a member's role changes, a member is removed, or the person
 * leaves. Making the change is the page's: `onConfirm` answers why it was not made, if it was not.
 */
export function MemberDialog({
  organizationName,
  change,
  runners,
  onConfirm,
  onClose,
}: {
  readonly organizationName: string;
  /** The change to ask about; the dialog is open while there is one. */
  readonly change: MemberChange | undefined;
  /** The organization's runners, once read. */
  readonly runners: readonly Runner[] | undefined;
  /** Sent again after a failure, it gets the same key, so the change is made once. */
  readonly onConfirm: (change: MemberChange, idempotencyKey: string) => Promise<string | undefined>;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const ids = useId();
  const [formError, setFormError] = useState<string | undefined>(undefined);
  const [isPending, setIsPending] = useState(false);
  const key = useRef('');

  const isOpen = change !== undefined;
  useEffect(() => {
    const element = dialog.current;
    if (element === null) {
      return;
    }
    if (isOpen && !element.open) {
      setFormError(undefined);
      key.current = globalThis.crypto.randomUUID();
      element.showModal();
    } else if (!isOpen && element.open) {
      element.close();
    }
  }, [isOpen]);

  async function confirm(asked: MemberChange) {
    setFormError(undefined);
    setIsPending(true);
    try {
      const refused = await onConfirm(asked, key.current);
      if (refused === undefined) {
        dialog.current?.close();
      } else {
        // A refusal is an answer, which its key would only repeat: the next try is a new request.
        key.current = globalThis.crypto.randomUUID();
        setFormError(refused);
      }
    } catch {
      setFormError('That couldn’t be saved. Check your connection and try again.');
    } finally {
      setIsPending(false);
    }
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (change !== undefined && !isPending) {
      void confirm(change);
    }
  }

  const words = change === undefined ? undefined : wordsOf(change, organizationName);
  return (
    <dialog
      ref={dialog}
      className="runner-dialog"
      aria-labelledby={`${ids}-title`}
      aria-describedby={`${ids}-text`}
      onClose={onClose}
    >
      {change === undefined || words === undefined ? null : (
        <form className="runner-form" noValidate onSubmit={submit}>
          <h2 id={`${ids}-title`} className="runner-dialog-title runner-dialog-name">
            {words.title}
          </h2>
          <p id={`${ids}-text`} className="runner-dialog-name">
            <Consequence change={change} />
          </p>
          <RunnersThatStay change={change} runners={runners} />
          {formError === undefined ? null : (
            <p className="runner-alert" role="alert">
              {formError}
            </p>
          )}
          <div className="runner-actions">
            <button
              type="button"
              className="runner-secondary"
              onClick={() => {
                dialog.current?.close();
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className={words.isDanger ? 'runner-danger' : 'runner-primary'}
              disabled={isPending}
            >
              {isPending ? <Spinner /> : null}
              {isPending ? words.busy : words.button}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
