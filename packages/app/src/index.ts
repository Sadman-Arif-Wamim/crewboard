export {
  notAMember,
  passkeyAlreadyRegistered,
  signInFailed,
  unauthenticated,
  type NotAMember,
  type PasskeyAlreadyRegistered,
  type PasskeyRejected,
  type SignInFailed,
  type Unauthenticated,
} from './identity/errors.ts';
export {
  beginAddPasskey,
  completeAddPasskey,
  listPasskeys,
  removePasskey,
  type AddPasskeyStarted,
  type PasskeyDeps,
} from './identity/passkeys.ts';
export type {
  ChallengeStore,
  CoreDeps,
  CredentialResponse,
  IdentityStore,
  OrganizationMembership,
  PasskeyVerifier,
  Person,
  SignedInStore,
} from './identity/ports.ts';
export {
  checkMember,
  describeMe,
  resolveMember,
  resolveSession,
  signOut,
  type Me,
  type Member,
  type SessionDeps,
} from './identity/sessions.ts';
export {
  createProject,
  type CreateProjectDeps,
  type CreateProjectFailure,
  type CreatedProject,
} from './projects/create-project.ts';
export {
  projectKeyTaken,
  type ProjectKeyTaken,
  type ProjectStore,
  type RecordedProject,
} from './projects/ports.ts';
export { beginSignIn, completeSignIn, type SignInDeps, type SignedIn } from './identity/sign-in.ts';
export {
  beginSignUp,
  completeSignUp,
  type SignUpDeps,
  type SignUpFailure,
  type SignUpStarted,
  type SignedUp,
} from './identity/sign-up.ts';
export { errorCodeAttribute, inUseCaseSpan, type Tracer, type UseCaseSpan } from './tracing.ts';
