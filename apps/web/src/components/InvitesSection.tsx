import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { OpenInvite } from '../api.ts';
import { inviteLink, makeInviteToken } from '../invite-link.ts';
import { inviteRefusalWords, invitesQuery, invitesQueryKey } from '../invites.ts';
import { joinedOn } from '../member-words.ts';
import { visibleText } from '../review.ts';
import { Skeleton } from './Skeleton.tsx';
import { Spinner } from './Spinner.tsx';

/** The link just made. It is nowhere but on this page, so it cannot be shown again. */
interface NewLink {
  readonly inviteId: string;
  readonly link: string;
}

/**
 * Making, listing and revoking invites (ADR 0060), for admins. This browser makes each link's token
 * and sends the server its hash only.
 */
export function InvitesSection({
  organizationId,
  nameOf,
  onSay,
}: {
  readonly organizationId: string;
  /** A member's name; undefined while the members are not read, or for somebody else. */
  readonly nameOf: (userId: string) => string | undefined;
  /** Puts what happened in the page's live region; empty clears it. */
  readonly onSay: (words: string) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const invites = useQuery(invitesQuery(api, organizationId));
  const [newLink, setNewLink] = useState<NewLink | undefined>(undefined);
  const [copied, setCopied] = useState<'yes' | 'refused' | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLInputElement>(null);
  /** What a request that got no answer sent. Sent again, it makes the same invite, not a second. */
  const unanswered = useRef<{ key: string; token: string; tokenHash: string } | undefined>(
    undefined,
  );

  // The new link is what the admin came for: focus reads it out and selects it.
  useEffect(() => {
    if (newLink !== undefined) {
      field.current?.focus();
    }
  }, [newLink]);

  const readAgain = () =>
    queryClient.invalidateQueries({ queryKey: invitesQueryKey(organizationId) });

  const create = useMutation({
    mutationFn: async () => {
      const asked = (unanswered.current ??= {
        key: globalThis.crypto.randomUUID(),
        ...(await makeInviteToken()),
      });
      const answered = await api.createInvite(organizationId, asked.tokenHash, asked.key);
      unanswered.current = undefined;
      return { answered, token: asked.token };
    },
    onMutate: () => {
      onSay('');
    },
    onSuccess: async ({ answered, token }) => {
      if (answered.kind === 'ok') {
        setCopied(undefined);
        setNewLink({
          inviteId: answered.value.id,
          link: inviteLink(window.location.origin, token),
        });
        onSay('Invite link created.');
      }
      await readAgain();
    },
  });

  const revoke = useMutation({
    mutationFn: (invite: OpenInvite) =>
      api.revokeInvite(organizationId, invite.id, globalThis.crypto.randomUUID()),
    onMutate: () => {
      onSay('');
    },
    onSuccess: async (answered, invite) => {
      await readAgain();
      if (answered.kind === 'ok') {
        setNewLink((shown) => (shown?.inviteId === invite.id ? undefined : shown));
        onSay('Invite revoked. Its link no longer works.');
      } else if (answered.code === 'InviteNotFound') {
        onSay('That invite was already used or had ended.');
      }
      // The row with the button is gone.
      heading.current?.focus();
    },
  });

  async function copy(link: string) {
    try {
      await navigator.clipboard.writeText(link);
      setCopied('yes');
      onSay('Link copied.');
    } catch {
      // Focus selects the link, and reads out the hint that says so.
      setCopied('refused');
      field.current?.focus();
    }
  }

  const refusal =
    create.data?.answered.kind === 'refused'
      ? create.data.answered
      : revoke.data?.kind === 'refused' && revoke.data.code !== 'InviteNotFound'
        ? revoke.data
        : undefined;
  const problem =
    refusal !== undefined
      ? inviteRefusalWords(refusal)
      : create.isError || revoke.isError
        ? 'That couldn’t be saved. Check your connection and try again.'
        : undefined;

  return (
    <section className="agents-section" aria-labelledby="invites-title">
      <h2 id="invites-title" ref={heading} tabIndex={-1} className="agents-title">
        Invite people
      </h2>
      <p className="agents-text">
        An invite link lets one person join as a member. It works once, and for 7 days. Send it only
        to the person it’s for: whoever opens it first can join.
      </p>
      {problem === undefined ? null : (
        <p className="agents-form-error" role="alert">
          {problem}
        </p>
      )}
      {newLink === undefined ? null : (
        <div className="agents-field">
          <label htmlFor="invite-link">New invite link</label>
          <div className="agents-invite-link">
            <input
              id="invite-link"
              ref={field}
              className="agents-input"
              type="text"
              readOnly
              value={newLink.link}
              aria-describedby="invite-link-hint"
              onFocus={(event) => {
                event.currentTarget.select();
              }}
            />
            <button
              type="button"
              className="agents-button"
              onClick={() => {
                void copy(newLink.link);
              }}
            >
              {copied === 'yes' ? 'Copied' : 'Copy link'}
            </button>
          </div>
          <span id="invite-link-hint" className="agents-muted">
            {copied === 'refused'
              ? 'Your browser didn’t allow copying. The link is selected: copy it yourself.'
              : 'This is the only time it’s shown. crewboard doesn’t keep it.'}
          </span>
        </div>
      )}
      <div className="agents-form-actions">
        <button
          type="button"
          className="agents-button agents-button-primary"
          disabled={create.isPending}
          onClick={() => {
            revoke.reset();
            create.mutate();
          }}
        >
          {create.isPending ? <Spinner /> : null}
          {create.isPending ? 'Creating…' : 'Create invite link'}
        </button>
      </div>
      <h3 className="agents-subtitle">Open invites</h3>
      {invites.isError ? (
        <p className="agents-text" role="alert">
          The invites couldn’t be loaded. Reload the page to try again.
        </p>
      ) : invites.data === undefined ? (
        <Skeleton label="Loading…" />
      ) : invites.data.length === 0 ? (
        <p className="agents-none">There are no open invites.</p>
      ) : (
        <div className="agents-scroll">
          <table className="agents-table" aria-label="Open invites">
            <thead>
              <tr>
                <th scope="col">Created by</th>
                <th scope="col">Created</th>
                <th scope="col">Works until</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {invites.data.map((invite) => {
                const maker = visibleText(nameOf(invite.created_by) ?? 'Another admin');
                const until = joinedOn(invite.expires_at);
                return (
                  <tr key={invite.id}>
                    <th scope="row" className="agents-name">
                      {maker}
                      {invite.id === newLink?.inviteId ? (
                        <span className="agents-muted"> (the link above)</span>
                      ) : null}
                    </th>
                    <td>
                      <time dateTime={invite.created_at}>{joinedOn(invite.created_at)}</time>
                    </td>
                    <td>
                      <time dateTime={invite.expires_at}>{until}</time>
                    </td>
                    <td className="agents-actions">
                      <button
                        type="button"
                        className="agents-button agents-button-danger"
                        aria-label={`Revoke the invite by ${maker} that works until ${until}`}
                        disabled={revoke.isPending}
                        onClick={() => {
                          create.reset();
                          revoke.mutate(invite);
                        }}
                      >
                        Revoke
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
