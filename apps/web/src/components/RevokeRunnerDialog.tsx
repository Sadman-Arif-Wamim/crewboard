import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { Runner } from '../api.ts';
import { runnersQueryKey } from '../runners.ts';
import './RunnerDialogs.css';
import { Spinner } from './Spinner.tsx';

/** A modal dialog that asks before revoking a runner, since it cannot be undone. */
export function RevokeRunnerDialog({
  organizationId,
  runner,
  onClose,
  onRevoked,
}: {
  readonly organizationId: string;
  /** The runner to revoke; the dialog is open while there is one. */
  readonly runner: Runner | undefined;
  readonly onClose: () => void;
  /**
   * Called, before the dialog closes, once the runner is gone, and with it the button that
   * opened the dialog. Says what happened.
   */
  readonly onRevoked: (announcement: string) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const dialog = useRef<HTMLDialogElement>(null);
  const ids = useId();
  const [formError, setFormError] = useState<string | undefined>(undefined);
  // One key per opening, so a retry after a lost answer is answered as before.
  const key = useRef('');

  const revoke = useMutation({
    mutationFn: (runnerId: string) => api.revokeRunner(organizationId, runnerId, key.current),
    onSuccess: async () => {
      // Revoked now or already: either way the runner is gone.
      await queryClient.invalidateQueries({ queryKey: runnersQueryKey(organizationId) });
      onRevoked(`Revoked ${runner?.name ?? 'the runner'}.`);
      dialog.current?.close();
    },
    onError: () => {
      setFormError('The runner couldn’t be revoked. Check your connection and try again.');
    },
  });

  const isOpen = runner !== undefined;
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

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (runner !== undefined) {
      setFormError(undefined);
      revoke.mutate(runner.id);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="runner-dialog"
      aria-labelledby={`${ids}-title`}
      aria-describedby={`${ids}-text`}
      onClose={onClose}
    >
      <form className="runner-form" noValidate onSubmit={submit}>
        <h2 id={`${ids}-title`} className="runner-dialog-title">
          Revoke runner
        </h2>
        <p id={`${ids}-text`}>
          <strong>{runner?.name}</strong> will stop working at its next request. To use it again,
          start it and approve it again.
        </p>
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
          <button type="submit" className="runner-danger" disabled={revoke.isPending}>
            {revoke.isPending ? <Spinner /> : null}
            {revoke.isPending ? 'Revoking…' : 'Revoke runner'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
