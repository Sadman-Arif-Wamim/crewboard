import { useMutation } from '@tanstack/react-query';
import { useNavigate, useRouteContext, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { meQueryKey } from '../api.ts';
import { AuthLayout } from '../components/AuthLayout.tsx';
import '../components/controls.css';
import { KeyIcon } from '../components/icons.tsx';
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
  const heading = useRef<HTMLHeadingElement>(null);
  const hasSwitched = useRef(false);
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

  // Moving between steps puts focus on the new heading, so keyboard and screen reader users
  // know the card changed. The first render leaves focus where the browser put it.
  useEffect(() => {
    if (hasSwitched.current) {
      heading.current?.focus();
    }
  }, [step]);

  function switchTo(next: Step) {
    hasSwitched.current = true;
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
        <div className="signin-step">
          <span className="signin-badge">
            <KeyIcon />
          </span>
          <div>
            <h1 ref={heading} tabIndex={-1} className="signin-title">
              Sign in to crewboard
            </h1>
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
            <KeyIcon size={16} />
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
      <form className="signin-step" onSubmit={submitSignUp}>
        <div>
          <h1 ref={heading} tabIndex={-1} className="signin-title">
            Create your account
          </h1>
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
          <KeyIcon size={16} />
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
