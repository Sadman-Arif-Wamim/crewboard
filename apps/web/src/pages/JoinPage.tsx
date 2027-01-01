import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate, useRouteContext } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { meQuery, meQueryKey, type Invitation, type Me, type MeResult } from '../api.ts';
import { settingKeys, writeSetting } from '../browser-storage.ts';
import { AuthLayout } from '../components/AuthLayout.tsx';
import '../components/controls.css';
import { JoinAsNewPerson } from '../components/JoinAsNewPerson.tsx';
import { Spinner } from '../components/Spinner.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import { useSignOut } from '../components/use-sign-out.ts';
import { forgetInviteToken } from '../invite-link.ts';
import { joinedOn } from '../member-words.ts';
import { passkeyFailureMessage } from '../passkeys.ts';
import { visibleText } from '../review.ts';
import './JoinPage.css';
import './SignInPage.css';

const thisPage = getRouteApi('/join');

const endedWords =
  'It may be incomplete, used, revoked or expired. Ask whoever sent it for a new one. If you joined with it already, you don’t need it any more.';

/**
 * Where an invite's link leads (ADR 0060). Opening it changes nothing: the page says who invites the
 * person where, and joining takes a click. The router has moved the link's token out of the address.
 */
export function JoinPage() {
  const { inviteToken } = thisPage.useRouteContext();
  return (
    <AuthLayout>
      <title>crewboard · Join an organization</title>
      {inviteToken === undefined ? (
        <Ended title="Open your invite link again">
          This page needs the whole link you were sent. It forgets the link once you join, say no,
          or close the tab.
        </Ended>
      ) : (
        // Another link, pasted into this tab, starts over.
        <OpenedLink key={inviteToken} inviteToken={inviteToken} />
      )}
    </AuthLayout>
  );
}

/** Forgets the link and goes on without it. */
function useLeave() {
  const { queryClient } = useRouteContext({ from: '__root__' });
  const navigate = useNavigate();
  return () => {
    forgetInviteToken();
    const isSignedIn = queryClient.getQueryData<MeResult>(meQueryKey)?.kind === 'signed-in';
    void navigate({ to: isSignedIn ? '/board' : '/sign-in', replace: true });
  };
}

/** The link leads nowhere, or not any more. */
function Ended({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  const leave = useLeave();
  return (
    <div key={title} className="signin-step">
      <div>
        <StepHeading className="signin-title">{title}</StepHeading>
        <p className="signin-lead">{children}</p>
      </div>
      <button type="button" className="control-primary" onClick={leave}>
        Go to crewboard
      </button>
    </div>
  );
}

function Checking({ children }: { readonly children: ReactNode }) {
  return (
    <p className="join-checking" role="status">
      <Spinner /> {children}
    </p>
  );
}

function OpenedLink({ inviteToken }: { readonly inviteToken: string }) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const navigate = useNavigate();
  const leave = useLeave();
  // Names this visit's answer in the cache, where the token itself does not belong.
  const [visit] = useState(() => globalThis.crypto.randomUUID());
  const me = useQuery(meQuery(api));
  const found = useQuery({
    queryKey: ['invitation', visit],
    queryFn: () => api.lookUpInvite(inviteToken),
    ...{ staleTime: Infinity, gcTime: 0 },
  });
  const [ended, setEnded] = useState<string | undefined>(undefined);
  const [isEntering, setIsEntering] = useState(false);

  /** Opens the organization's board. The link has done its work, so it is forgotten. */
  async function enter(organizationId: string) {
    setIsEntering(true);
    forgetInviteToken();
    writeSetting(settingKeys.organization, organizationId);
    await queryClient.invalidateQueries({ queryKey: meQueryKey, refetchType: 'none' });
    await navigate({ to: '/board', replace: true });
  }

  if (isEntering) {
    return <Checking>Opening the board…</Checking>;
  }
  if (ended !== undefined) {
    return <Ended title="This invite link can’t be used">{ended}</Ended>;
  }
  const isBusy = found.data?.kind === 'refused' && found.data.status === 429;
  if (me.isError || found.isError || isBusy) {
    return (
      <div className="signin-step">
        <StepHeading className="signin-title">Your invite couldn’t be checked</StepHeading>
        <p className="signin-alert" role="alert">
          {isBusy
            ? passkeyFailureMessage('too-many-attempts')
            : 'Something went wrong on our side. Try again in a moment.'}
        </p>
        <button
          type="button"
          className="control-primary"
          disabled={me.isFetching || found.isFetching}
          onClick={() => {
            void me.refetch();
            void found.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  if (me.data === undefined || found.data === undefined) {
    return <Checking>Checking your invite…</Checking>;
  }
  if (found.data.kind === 'refused') {
    return <Ended title="This invite link can’t be used">{endedWords}</Ended>;
  }

  const invitation = found.data.value;
  const { id: organizationId } = invitation.organization;
  return (
    <>
      {me.data.kind === 'signed-in' ? (
        <JoinAsPerson
          key={me.data.me.user.id}
          {...{ me: me.data.me, inviteToken, invitation }}
          onEnter={() => enter(organizationId)}
          onEnded={() => {
            setEnded(endedWords);
          }}
        />
      ) : (
        <JoinAsNewPerson
          inviteToken={inviteToken}
          invitation={<InvitationWords invitation={invitation} />}
          onJoined={() => enter(organizationId)}
          onEnded={setEnded}
        />
      )}
      <p className="signin-switch">
        <button type="button" className="control-link" onClick={leave}>
          Not now
        </button>
      </p>
    </>
  );
}

/** Who invites where. Both names are other people's words, so they never stand in a heading. */
function InvitationWords({ invitation }: { readonly invitation: Invitation }) {
  return (
    <p className="signin-lead join-names">
      <strong>{visibleText(invitation.invited_by.display_name)}</strong> invites you to join{' '}
      <strong>{visibleText(invitation.organization.name)}</strong> as a member. The link works until{' '}
      <time dateTime={invitation.expires_at}>{joinedOn(invitation.expires_at)}</time>. Join only if
      you expected this: anyone can choose any name.
    </p>
  );
}

/** Joining for somebody signed in, who sees as whom and can switch account first. */
function JoinAsPerson({
  me,
  inviteToken,
  invitation,
  onEnter,
  onEnded,
}: {
  readonly me: Me;
  readonly inviteToken: string;
  readonly invitation: Invitation;
  readonly onEnter: () => Promise<void>;
  readonly onEnded: () => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const signOut = useSignOut({ staysHere: true });
  const isMember = me.organizations.some(({ id }) => id === invitation.organization.id);

  const join = useMutation({
    mutationFn: () => api.acceptInvite(inviteToken),
    onSuccess: async (answered) => {
      if (answered.kind === 'ok') {
        if (answered.value.already_member) {
          // This page did not know yet. Once it does, it says so.
          await queryClient.invalidateQueries({ queryKey: meQueryKey });
        } else {
          await onEnter();
        }
      } else if (answered.status === 404) {
        onEnded();
      } else if (answered.status === 401) {
        queryClient.setQueryData<MeResult>(meQueryKey, { kind: 'signed-out' });
      }
    },
  });

  const tooMany = join.data?.kind === 'refused' && join.data.status === 429;
  const problem = signOut.isError
    ? 'Couldn’t sign out. Try again.'
    : tooMany
      ? passkeyFailureMessage('too-many-attempts')
      : join.isError
        ? 'Something went wrong on our side. Try again in a moment.'
        : undefined;
  const name = <strong>{visibleText(me.user.display_name)}</strong>;

  return (
    <div key={isMember ? 'member' : 'join'} className="signin-step">
      <div>
        <StepHeading className="signin-title">
          {isMember ? 'You’re a member already' : 'You’re invited'}
        </StepHeading>
        {isMember ? (
          <p className="signin-lead join-names">
            You’re signed in as {name}, who belongs to{' '}
            <strong>{visibleText(invitation.organization.name)}</strong>. There’s nothing more to
            do.
          </p>
        ) : (
          <>
            <InvitationWords invitation={invitation} />
            <p className="signin-lead join-names">You’ll join as {name}.</p>
          </>
        )}
      </div>
      {problem === undefined ? null : (
        <p className="signin-alert" role="alert">
          {problem}
        </p>
      )}
      <button
        type="button"
        className="control-primary"
        disabled={join.isPending || signOut.isPending}
        onClick={() => {
          if (isMember) {
            void onEnter();
          } else {
            join.mutate();
          }
        }}
      >
        {join.isPending ? <Spinner /> : null}
        {isMember ? 'Open the board' : join.isPending ? 'Joining…' : 'Join'}
      </button>
      <p className="signin-switch">
        Not you?{' '}
        <button
          type="button"
          className="control-link"
          disabled={join.isPending || signOut.isPending}
          onClick={() => {
            signOut.mutate();
          }}
        >
          Switch account
        </button>
      </p>
    </div>
  );
}
