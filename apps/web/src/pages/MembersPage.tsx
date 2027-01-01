import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate, useRouteContext, useRouter } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { meQueryKey, type Member } from '../api.ts';
import { InvitesSection } from '../components/InvitesSection.tsx';
import { MemberDialog } from '../components/MemberDialog.tsx';
import { Skeleton } from '../components/Skeleton.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import { TopBar } from '../components/TopBar.tsx';
import { invitesQueryKey } from '../invites.ts';
import { isDoneAlready, joinedOn, memberRefusalWords, type MemberChange } from '../member-words.ts';
import { formerMembersQueryKey, membersQuery, membersQueryKey } from '../members.ts';
import { rereadMembership } from '../membership.ts';
import { canManageMembers, roleLabel } from '../organization.ts';
import { visibleText } from '../review.ts';
import { runnersQuery } from '../runners.ts';
import './AgentsPage.css';

const workspace = getRouteApi('/_signed-in/_workspace');

/** What happened, for the page's live region. */
function doneWords(change: MemberChange): string {
  const name = visibleText(change.member.display_name);
  if (change.kind === 'role') {
    const who = change.isSelf ? 'You are' : `${name} is`;
    return change.to === 'admin' ? `${who} now an admin.` : `${who} now a member.`;
  }
  return `Removed ${name}.`;
}

/**
 * Who belongs to the organization. Everyone may read it and leave; admins also change roles, remove
 * people (ADR 0059) and invite others (ADR 0060).
 */
export function MembersPage() {
  const { organization, me } = workspace.useRouteContext();
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const router = useRouter();
  const navigate = useNavigate();
  const manages = canManageMembers(organization);
  const members = useQuery(membersQuery(api, organization.id));
  const runners = useQuery(runnersQuery(api, organization.id));
  const [change, setChange] = useState<MemberChange | undefined>(undefined);
  const [announcement, setAnnouncement] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const announceNext = useRef<string | undefined>(undefined);

  async function confirm(asked: MemberChange, key: string): Promise<string | undefined> {
    const answered =
      asked.kind === 'role'
        ? await api.changeMemberRole(organization.id, asked.member.id, asked.to, key)
        : await api.removeMember(organization.id, asked.member.id, key);
    if (answered.kind === 'refused' && !isDoneAlready(asked, answered)) {
      if (answered.code === 'MemberNotFound') {
        await queryClient.invalidateQueries({ queryKey: membersQueryKey(organization.id) });
      }
      return memberRefusalWords(answered);
    }
    if (asked.kind === 'leave') {
      // The chooser reads again where the person belongs, and says so if that is nowhere.
      await queryClient.invalidateQueries({ queryKey: meQueryKey, refetchType: 'none' });
      await navigate({ to: '/choose-organization' });
      return undefined;
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: membersQueryKey(organization.id) }),
      queryClient.invalidateQueries({ queryKey: formerMembersQueryKey(organization.id) }),
      // Whoever is no longer an admin takes their open invites with them.
      queryClient.invalidateQueries({ queryKey: invitesQueryKey(organization.id) }),
    ]);
    if (asked.kind === 'role' && asked.isSelf) {
      await rereadMembership(queryClient, router);
    }
    announceNext.current = doneWords(asked);
    return undefined;
  }

  /** The button that opened the dialog may be gone, so focus moves to the list's heading. */
  function afterDialogCloses() {
    setChange(undefined);
    const words = announceNext.current;
    announceNext.current = undefined;
    if (words !== undefined) {
      heading.current?.focus();
      setAnnouncement(words);
    }
  }

  return (
    <>
      <title>crewboard · Members</title>
      <StepHeading className="visually-hidden">Members</StepHeading>
      <TopBar page="Members" />
      <div className="agents-page">
        {/* Always in the page, so screen readers notice it change; seen once it says something. */}
        <p className={announcement === '' ? 'visually-hidden' : 'agents-confirmed'} role="status">
          {announcement}
        </p>
        <section className="agents-section" aria-labelledby="members-title">
          <h2 id="members-title" ref={heading} tabIndex={-1} className="agents-title">
            People in {visibleText(organization.name)}
          </h2>
          <p className="agents-text">
            Everyone here can work on projects, submit briefs and review changes.{' '}
            {manages
              ? 'Admins also manage runners, engines and members.'
              : 'Only an admin can change roles or remove people.'}
          </p>
          {members.isError ? (
            <p className="agents-text" role="alert">
              The members couldn’t be loaded. Reload the page to try again.
            </p>
          ) : members.data === undefined ? (
            <Skeleton label="Loading…" />
          ) : (
            <div className="agents-scroll">
              <table className="agents-table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Role</th>
                    <th scope="col">Joined</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {members.data.map((member) => (
                    <MemberRow
                      key={member.id}
                      member={member}
                      isSelf={member.id === me.user.id}
                      manages={manages}
                      onChange={(asked) => {
                        setAnnouncement('');
                        setChange(asked);
                      }}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        {manages ? (
          <InvitesSection
            organizationId={organization.id}
            nameOf={(userId) => members.data?.find(({ id }) => id === userId)?.display_name}
            onSay={setAnnouncement}
          />
        ) : null}
      </div>
      <MemberDialog
        organizationName={organization.name}
        change={change}
        runners={runners.data}
        onConfirm={confirm}
        onClose={afterDialogCloses}
      />
    </>
  );
}

function MemberRow({
  member,
  isSelf,
  manages,
  onChange,
}: {
  readonly member: Member;
  readonly isSelf: boolean;
  readonly manages: boolean;
  readonly onChange: (change: MemberChange) => void;
}) {
  const name = visibleText(member.display_name);
  const to = member.role === 'admin' ? 'member' : 'admin';
  const roleButton = to === 'admin' ? 'Make admin…' : 'Make member…';
  return (
    <tr>
      <th scope="row" className="agents-name">
        {name}
        {isSelf ? <span className="agents-muted"> (you)</span> : null}
      </th>
      <td>{roleLabel(member.role)}</td>
      <td>
        <time dateTime={member.joined_at}>{joinedOn(member.joined_at)}</time>
      </td>
      <td className="agents-actions">
        {manages ? (
          <button
            type="button"
            className="agents-button"
            // The visible words come first, so that saying them by voice finds the button.
            aria-label={`${roleButton} ${name}`}
            onClick={() => {
              onChange({ kind: 'role', member, to, isSelf });
            }}
          >
            {roleButton}
          </button>
        ) : null}{' '}
        {isSelf ? (
          <button
            type="button"
            className="agents-button agents-button-danger"
            onClick={() => {
              onChange({ kind: 'leave', member });
            }}
          >
            Leave…
          </button>
        ) : manages ? (
          <button
            type="button"
            className="agents-button agents-button-danger"
            aria-label={`Remove… ${name}`}
            onClick={() => {
              onChange({ kind: 'remove', member });
            }}
          >
            Remove…
          </button>
        ) : null}
      </td>
    </tr>
  );
}
