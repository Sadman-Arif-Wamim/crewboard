import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { PendingPairing } from '../api.ts';
import {
  checkPairingCode,
  normalizePairingCode,
  pendingPairingsQueryKey,
  refusalOfApprove,
  runnersQueryKey,
} from '../runners.ts';
import './RunnerDialogs.css';
import { Spinner } from './Spinner.tsx';

/**
 * A modal dialog that approves a runner once the person types the code from its log. The page
 * never shows the code: typing it proves the person sees the runner they started (ADR 0026).
 */
export function ApproveRunnerDialog({
  organizationId,
  pairing,
  onClose,
  onSettled,
}: {
  readonly organizationId: string;
  /** The request to approve; the dialog is open while there is one. */
  readonly pairing: PendingPairing | undefined;
  readonly onClose: () => void;
  /**
   * Called, before the dialog closes, once the request is approved or can no longer be: it
   * leaves the waiting list, and with it the button that opened the dialog. Says what happened.
   */
  readonly onSettled: (announcement: string) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const dialog = useRef<HTMLDialogElement>(null);
  const ids = useId();
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<string | undefined>(undefined);
  // The same code, sent again after a failure, keeps its key, so a retry is answered as before.
  const sent = useRef<{ readonly code: string; readonly key: string } | undefined>(undefined);

  const approve = useMutation({
    mutationFn: (input: { readonly pairingId: string; readonly code: string }) => {
      if (sent.current?.code !== input.code) {
        sent.current = { code: input.code, key: globalThis.crypto.randomUUID() };
      }
      return api.approvePairing(organizationId, input.pairingId, input.code, sent.current.key);
    },
    onSuccess: async (answer) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: pendingPairingsQueryKey(organizationId) }),
        queryClient.invalidateQueries({ queryKey: runnersQueryKey(organizationId) }),
      ]);
      if (answer.kind === 'ok') {
        onSettled(
          `Approved ${pairing?.name ?? 'the runner'}. It will be listed under Runners once it connects.`,
        );
        dialog.current?.close();
        return;
      }
      const refusal = refusalOfApprove(answer);
      if (refusal.onCode) {
        setCodeError(refusal.message);
        document.getElementById(`${ids}-code`)?.focus();
      } else {
        // The request can no longer be approved, so it is gone from the list when this closes.
        onSettled(refusal.message);
        setFormError(refusal.message);
      }
    },
    onError: () => {
      setFormError('The runner couldn’t be approved. Check your connection and try again.');
    },
  });

  const isOpen = pairing !== undefined;
  useEffect(() => {
    const element = dialog.current;
    if (element === null) {
      return;
    }
    if (isOpen && !element.open) {
      setCode('');
      setCodeError(undefined);
      setFormError(undefined);
      sent.current = undefined;
      element.showModal();
    } else if (!isOpen && element.open) {
      element.close();
    }
  }, [isOpen]);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pairing === undefined) {
      return;
    }
    const error = checkPairingCode(code);
    setCodeError(error);
    setFormError(undefined);
    if (error !== undefined) {
      document.getElementById(`${ids}-code`)?.focus();
      return;
    }
    approve.mutate({ pairingId: pairing.id, code: normalizePairingCode(code) });
  }

  return (
    <dialog
      ref={dialog}
      className="runner-dialog"
      aria-labelledby={`${ids}-title`}
      onClose={onClose}
    >
      <form className="runner-form" noValidate onSubmit={submit}>
        <h2 id={`${ids}-title`} className="runner-dialog-title">
          Approve runner
        </h2>
        <p className="runner-dialog-name">
          {/* The name is the runner's own: untrusted, so only ever text. */}
          <span className="runner-hint">Runner</span> <strong>{pairing?.name}</strong>
        </p>
        <p className="runner-warning">
          Approve only a runner you started yourself. It will run work for everyone in this
          organization.
        </p>
        {formError === undefined ? null : (
          <p className="runner-alert" role="alert">
            {formError}
          </p>
        )}
        <div className="runner-field">
          <label htmlFor={`${ids}-code`}>Code from the runner’s log</label>
          <input
            id={`${ids}-code`}
            className="runner-input mono"
            type="text"
            value={code}
            maxLength={20}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            placeholder="XXXX-XXXX"
            aria-invalid={codeError === undefined ? undefined : true}
            aria-describedby={
              codeError === undefined ? `${ids}-code-hint` : `${ids}-code-hint ${ids}-code-error`
            }
            onChange={(event) => {
              setCode(event.target.value);
            }}
          />
          <span id={`${ids}-code-hint`} className="runner-hint">
            The runner prints it when it starts, as 8 letters and digits.
          </span>
          {codeError === undefined ? null : (
            <span id={`${ids}-code-error`} className="runner-field-error">
              {codeError}
            </span>
          )}
        </div>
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
          <button type="submit" className="runner-primary" disabled={approve.isPending}>
            {approve.isPending ? <Spinner /> : null}
            {approve.isPending ? 'Approving…' : 'Approve runner'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
