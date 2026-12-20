import type { Api, AuthenticationCredential, RegistrationCredential } from './api.ts';

export type PasskeyFailure =
  | 'unsupported'
  | 'cancelled'
  | 'sign-in-failed'
  | 'already-registered'
  | 'expired'
  | 'invalid-name'
  | 'too-many-attempts';

export type PasskeyOutcome =
  { readonly kind: 'done' } | { readonly kind: 'failed'; readonly failure: PasskeyFailure };

const done: PasskeyOutcome = { kind: 'done' };
const failed = (failure: PasskeyFailure): PasskeyOutcome => ({ kind: 'failed', failure });

/** Whether this browser can use passkeys with the JSON helpers the board relies on. */
export function canUsePasskeys(): boolean {
  return (
    'PublicKeyCredential' in window &&
    'parseCreationOptionsFromJSON' in PublicKeyCredential &&
    'parseRequestOptionsFromJSON' in PublicKeyCredential
  );
}

/** The person dismissed the browser's prompt, or it timed out: both report NotAllowedError. */
function isDismissal(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotAllowedError';
}

function publicKeyCredentialOf(credential: Credential | null): PublicKeyCredential {
  if (!(credential instanceof PublicKeyCredential)) {
    throw new Error('The browser returned no passkey credential.');
  }
  return credential;
}

/** Creates the person's first passkey and their account, which also signs them in. */
export async function signUpWithPasskey(
  api: Api,
  credentials: CredentialsContainer,
  input: { readonly displayName: string; readonly organizationName: string | undefined },
): Promise<PasskeyOutcome> {
  if (!canUsePasskeys()) {
    return failed('unsupported');
  }
  const options = await api.signUpOptions(input.displayName);
  if (options.kind === 'refused') {
    return failed(options.status === 429 ? 'too-many-attempts' : 'invalid-name');
  }
  let created: PublicKeyCredential;
  try {
    created = publicKeyCredentialOf(
      await credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(
          // Safe: the server builds these options with SimpleWebAuthn for exactly this call.
          options.value.publicKey as unknown as PublicKeyCredentialCreationOptionsJSON,
        ),
      }),
    );
  } catch (error) {
    if (isDismissal(error)) {
      return failed('cancelled');
    }
    throw error;
  }
  const signedUp = await api.signUp({
    challengeId: options.value.challengeId,
    // Safe: toJSON() returns the W3C registration JSON, which the request schema describes.
    credential: created.toJSON() as RegistrationCredential,
    organizationName: input.organizationName,
  });
  if (signedUp.kind === 'ok') {
    return done;
  }
  switch (signedUp.status) {
    case 409:
      return failed('already-registered');
    case 422:
      return failed('invalid-name');
    case 429:
      return failed('too-many-attempts');
    default:
      return failed('expired');
  }
}

/** Signs in with any passkey saved for this site; the browser offers the ones it has. */
export async function signInWithPasskey(
  api: Api,
  credentials: CredentialsContainer,
): Promise<PasskeyOutcome> {
  if (!canUsePasskeys()) {
    return failed('unsupported');
  }
  const options = await api.signInOptions();
  if (options.kind === 'refused') {
    return failed('too-many-attempts');
  }
  let assertion: PublicKeyCredential;
  try {
    assertion = publicKeyCredentialOf(
      await credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(
          // Safe: the server builds these options with SimpleWebAuthn for exactly this call.
          options.value.publicKey as unknown as PublicKeyCredentialRequestOptionsJSON,
        ),
      }),
    );
  } catch (error) {
    if (isDismissal(error)) {
      return failed('cancelled');
    }
    throw error;
  }
  const signedIn = await api.signIn({
    challengeId: options.value.challengeId,
    // Safe: toJSON() returns the W3C assertion JSON, which the request schema describes.
    credential: assertion.toJSON() as AuthenticationCredential,
  });
  if (signedIn.kind === 'ok') {
    return done;
  }
  if (signedIn.status === 429) {
    return failed('too-many-attempts');
  }
  return failed(signedIn.status === 401 ? 'sign-in-failed' : 'expired');
}

/** What to tell the person, in the board's words. */
export function passkeyFailureMessage(failure: PasskeyFailure): string {
  switch (failure) {
    case 'unsupported':
      return 'This browser can’t use passkeys. Use a recent version of Chrome, Edge, Firefox or Safari.';
    case 'cancelled':
      return 'The passkey prompt was closed or timed out. Try again when you’re ready.';
    case 'sign-in-failed':
      return 'That passkey didn’t work. Try again, or create an account.';
    case 'already-registered':
      return 'This passkey already belongs to an account. Sign in with it instead.';
    case 'expired':
      return 'That took too long or didn’t verify. Try again.';
    case 'invalid-name':
      return 'Names need 1 to 200 characters, without control characters.';
    case 'too-many-attempts':
      return 'Too many attempts. Wait a few minutes, then try again.';
  }
}
