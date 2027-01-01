import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useState, type ReactNode, type SubmitEvent } from 'react';
import { meQueryKey } from '../api.ts';
import {
  canUsePasskeys,
  passkeyFailureMessage,
  signInWithPasskey,
  signUpWithPasskey,
  type PasskeyFailure,
  type PasskeyOutcome,
} from '../passkeys.ts';
import { KeyIcon } from './icons.tsx';
import { Spinner } from './Spinner.tsx';
import { StepHeading } from './StepHeading.tsx';

const unexpectedMessage = 'Something went wrong on our side. Try again in a moment.';

function failureOf(outcome: PasskeyOutcome | undefined): PasskeyFailure | undefined {
  return outcome?.kind === 'failed' ? outcome.failure : undefined;
}

/**
 * Joining for somebody who is not signed in: with a new account, or by signing in on this page, which
 * keeps the link. Signing in joins nothing yet; the page then asks.
 */
export function JoinAsNewPerson({
  inviteToken,
  invitation,
  onJoined,
  onEnded,
}: {
  readonly inviteToken: string;
  /** Who invited them where, shown above the form. */
  readonly invitation: ReactNode;
  readonly onJoined: () => Promise<void>;
  /** The link stopped working; `words` say what that means for the person. */
  readonly onEnded: (words: string) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const [step, setStep] = useState<'sign-up' | 'sign-in'>('sign-up');
  const supported = canUsePasskeys();

  const signUp = useMutation({
    mutationFn: (displayName: string) =>
      signUpWithPasskey(api, navigator.credentials, { displayName, inviteToken }),
    onSuccess: async (outcome) => {
      if (outcome.kind === 'done') {
        await onJoined();
      } else if (outcome.failure === 'invite-ended' || outcome.failure === 'invite-ended-late') {
        onEnded(passkeyFailureMessage(outcome.failure));
      } else if (outcome.failure === 'already-registered') {
        // Their account exists, perhaps from a try whose answer was lost: signing in tells.
        setStep('sign-in');
      }
    },
  });
  const signIn = useMutation({
    mutationFn: () => signInWithPasskey(api, navigator.credentials),
    onSuccess: async (outcome) => {
      if (outcome.kind === 'done') {
        await queryClient.invalidateQueries({ queryKey: meQueryKey });
      }
    },
  });

  function switchTo(next: 'sign-up' | 'sign-in') {
    signUp.reset();
    signIn.reset();
    setStep(next);
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get('displayName');
    signUp.mutate(typeof name === 'string' ? name.trim() : '');
  }

  const failure = supported
    ? (failureOf(signIn.data) ?? failureOf(signUp.data))
    : ('unsupported' as const);
  const message =
    signUp.isError || signIn.isError
      ? unexpectedMessage
      : failure === undefined
        ? undefined
        : passkeyFailureMessage(failure);
  const alert =
    message === undefined ? null : (
      <p className="signin-alert" role="alert">
        {message}
      </p>
    );

  if (step === 'sign-in') {
    return (
      <div key="sign-in" className="signin-step">
        <div>
          <StepHeading className="signin-title">Sign in to join</StepHeading>
          {invitation}
        </div>
        {alert}
        <button
          type="button"
          className="control-primary"
          disabled={!supported || signIn.isPending}
          onClick={() => {
            signUp.reset();
            signIn.mutate();
          }}
        >
          {signIn.isPending ? <Spinner /> : <KeyIcon size={16} />}
          {signIn.isPending ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
        </button>
        <p className="signin-switch">
          New to crewboard?{' '}
          <button
            type="button"
            className="control-link"
            onClick={() => {
              switchTo('sign-up');
            }}
          >
            Create an account
          </button>
        </p>
      </div>
    );
  }
  return (
    <form key="sign-up" className="signin-step" onSubmit={submit}>
      <div>
        <StepHeading className="signin-title">You’re invited</StepHeading>
        {invitation}
      </div>
      {alert}
      <label className="signin-field">
        Display name
        <input
          className="signin-input"
          type="text"
          name="displayName"
          placeholder="Ada Example"
          autoComplete="nickname"
          aria-describedby="join-hint"
          required
        />
        <span id="join-hint" className="signin-hint">
          How the others see you. No email or password: your passkey is your sign-in.
        </span>
      </label>
      <button type="submit" className="control-primary" disabled={!supported || signUp.isPending}>
        {signUp.isPending ? <Spinner /> : <KeyIcon size={16} />}
        {signUp.isPending ? 'Waiting for your passkey…' : 'Create a passkey and join'}
      </button>
      <p className="signin-switch">
        Already have an account?{' '}
        <button
          type="button"
          className="control-link"
          onClick={() => {
            switchTo('sign-in');
          }}
        >
          Sign in
        </button>
      </p>
    </form>
  );
}
