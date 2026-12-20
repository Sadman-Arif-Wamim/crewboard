import { useMutation } from '@tanstack/react-query';
import { useNavigate, useRouteContext, useSearch } from '@tanstack/react-router';
import { useState, type SubmitEvent } from 'react';
import { meQueryKey } from '../api.ts';
import { AuthLayout } from '../components/AuthLayout.tsx';
import '../components/controls.css';
import { KeyIcon } from '../components/icons.tsx';
import { Spinner } from '../components/Spinner.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import {
  canUsePasskeys,
  passkeyFailureMessage,
  signInWithPasskey,
  signUpWithPasskey,
  type PasskeyOutcome,
} from '../passkeys.ts';
import { destinationOf } from '../redirect.ts';
import './SignInPage.css';

type Step = 'sign-in' | 'sign-up';

const unexpectedMessage = 'Something went wrong on our side. Try again in a moment.';

function textField(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

/** What to show after an attempt: nothing while it runs or once it succeeded. */
function messageOf(
  outcome: PasskeyOutcome | undefined,
  failedUnexpectedly: boolean,
): string | undefined {
  if (failedUnexpectedly) {
    return unexpectedMessage;
  }
  return outcome?.kind === 'failed' ? passkeyFailureMessage(outcome.failure) : undefined;
}

export function SignInPage() {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const search = useSearch({ from: '/sign-in' });
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('sign-in');
  const supported = canUsePasskeys();

  async function finish(outcome: PasskeyOutcome) {
    if (outcome.kind === 'done') {
      await queryClient.invalidateQueries({ queryKey: meQueryKey });
      await navigate({ href: destinationOf(search.redirect, window.location.origin) });
    }
  }

  const signIn = useMutation({
    mutationFn: () => signInWithPasskey(api, navigator.credentials),
    onSuccess: finish,
  });
  const signUp = useMutation({
    mutationFn: (input: { displayName: string; organizationName: string | undefined }) =>
      signUpWithPasskey(api, navigator.credentials, input),
    onSuccess: finish,
  });

  function switchTo(next: Step) {
    signIn.reset();
    signUp.reset();
    setStep(next);
  }

  function submitSignUp(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const organizationName = textField(data, 'organizationName');
    signUp.mutate({
      displayName: textField(data, 'displayName'),
      organizationName: organizationName === '' ? undefined : organizationName,
    });
  }

  const unsupportedMessage = supported ? undefined : passkeyFailureMessage('unsupported');

  if (step === 'sign-in') {
    const message = unsupportedMessage ?? messageOf(signIn.data, signIn.isError);
    return (
      <AuthLayout>
        <title>crewboard · Sign in</title>
        <div key="sign-in" className="signin-step">
          <span className="signin-badge">
            <KeyIcon />
          </span>
          <div>
            <StepHeading className="signin-title">Sign in to crewboard</StepHeading>
            <p className="signin-lead">Use the passkey saved on this device or on your phone.</p>
          </div>
          {message === undefined ? null : (
            <p className="signin-alert" role="alert">
              {message}
            </p>
          )}
          <button
            type="button"
            className="control-primary"
            disabled={!supported || signIn.isPending}
            onClick={() => {
              signIn.mutate();
            }}
          >
            {signIn.isPending ? <Spinner /> : <KeyIcon size={16} />}
            {signIn.isPending ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
          </button>
          <p className="signin-fine">
            Your device asks for your fingerprint, face or screen-lock PIN. That check stays on your
            device; crewboard never sees it.
          </p>
          <div className="signin-divider" />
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
      </AuthLayout>
    );
  }

  const message = unsupportedMessage ?? messageOf(signUp.data, signUp.isError);
  return (
    <AuthLayout>
      <title>crewboard · Create your account</title>
      <form key="sign-up" className="signin-step" onSubmit={submitSignUp}>
        <div>
          <StepHeading className="signin-title">Create your account</StepHeading>
          <p className="signin-lead">No email or password. Your passkey is your sign-in.</p>
        </div>
        {message === undefined ? null : (
          <p className="signin-alert" role="alert">
            {message}
          </p>
        )}
        <label className="signin-field">
          Display name
          <input
            className="signin-input"
            type="text"
            name="displayName"
            placeholder="Ada Example"
            autoComplete="nickname"
            required
          />
        </label>
        <label className="signin-field">
          <span>
            Organization name <span className="signin-optional">optional</span>
          </span>
          <input
            className="signin-input"
            type="text"
            name="organizationName"
            placeholder="Example Org"
            autoComplete="organization"
            aria-describedby="organization-hint"
          />
          <span id="organization-hint" className="signin-hint">
            Leave it empty to name it after you. You’ll be its owner.
          </span>
        </label>
        <button type="submit" className="control-primary" disabled={!supported || signUp.isPending}>
          {signUp.isPending ? <Spinner /> : <KeyIcon size={16} />}
          {signUp.isPending ? 'Waiting for your passkey…' : 'Create a passkey'}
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
    </AuthLayout>
  );
}
