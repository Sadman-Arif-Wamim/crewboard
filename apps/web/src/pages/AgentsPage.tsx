import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link, useRouteContext } from '@tanstack/react-router';
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { PendingPairing, Runner } from '../api.ts';
import { AgentProfileSection } from '../components/AgentProfileSection.tsx';
import { ApproveRunnerDialog } from '../components/ApproveRunnerDialog.tsx';
import { RevokeRunnerDialog } from '../components/RevokeRunnerDialog.tsx';
import { Skeleton } from '../components/Skeleton.tsx';
import { StepHeading } from '../components/StepHeading.tsx';
import { TopBar } from '../components/TopBar.tsx';
import {
  lastSeen,
  leaseLeft,
  pendingPairingsQuery,
  problemLabel,
  runnersQuery,
  statusLabel,
  timeLeft,
  workingWords,
} from '../runners.ts';
import { engineListText } from '../agent-profile.ts';
import { canManageRunners } from '../organization.ts';
import './AgentsPage.css';

const workspace = getRouteApi('/_signed-in/_workspace');

/** The time now, moved on every few seconds, so "min left" and "min ago" stay true. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}

/**
 * The organization's runners and the requests to pair new ones (ADR 0026). Names come from the
 * runners themselves, so they are untrusted and only ever rendered as text.
 */
export function AgentsPage() {
  const { organization } = workspace.useRouteContext();
  const manages = canManageRunners(organization);
  const { api } = useRouteContext({ from: '__root__' });
  const pending = useQuery(pendingPairingsQuery(api, organization.id));
  const runners = useQuery(runnersQuery(api, organization.id));
  const now = useNow(5_000);
  const [approving, setApproving] = useState<PendingPairing | undefined>(undefined);
  const [revoking, setRevoking] = useState<Runner | undefined>(undefined);
  const pendingHeading = useRef<HTMLHeadingElement>(null);
  const runnersHeading = useRef<HTMLHeadingElement>(null);
  const [announcement, setAnnouncement] = useState('');
  // Where focus goes once a dialog closes, when the button that opened it is gone.
  const afterClose = useRef<
    | { readonly heading: RefObject<HTMLHeadingElement | null>; readonly announcement: string }
    | undefined
  >(undefined);

  /**
   * Runs as a dialog closes, after the browser has returned focus to the button that opened
   * it. If that button is going away, focus moves to its section's heading instead, so keyboard
   * users keep their place, and the change is announced.
   */
  function afterDialogCloses() {
    const next = afterClose.current;
    afterClose.current = undefined;
    if (next !== undefined) {
      next.heading.current?.focus();
      setAnnouncement(next.announcement);
    }
  }

  return (
    <>
      <title>crewboard · Agents and runs</title>
      <StepHeading className="visually-hidden">Agents and runs</StepHeading>
      <TopBar page="Agents and runs" />
      <div className="agents-page">
        {/* Always in the page, so screen readers notice it change; seen once it says something. */}
        <p className={announcement === '' ? 'visually-hidden' : 'agents-confirmed'} role="status">
          {announcement}
        </p>
        <dl className="agents-metrics">
          <div className="agents-metric">
            <dt>Runners working</dt>
            <dd>{runners.data === undefined ? '—' : workingWords(runners.data)}</dd>
          </div>
          <div
            className={
              (pending.data?.length ?? 0) > 0 ? 'agents-metric agents-waiting' : 'agents-metric'
            }
          >
            <dt>Waiting for approval</dt>
            <dd>{pending.data?.length ?? '—'}</dd>
          </div>
        </dl>
        <section className="agents-section" aria-labelledby="pair-title">
          <h2 id="pair-title" className="agents-title">
            Pair a runner
          </h2>
          <p className="agents-text">
            Agents work through a runner on your own machine. Start one with this organization’s ID:{' '}
            <code className="agents-org-id">{organization.id}</code>. It prints a code in its log;{' '}
            {manages
              ? 'approve it below by typing that code.'
              : 'an admin approves it by typing that code.'}
          </p>
        </section>

        <section className="agents-section" aria-labelledby="pending-title">
          <h2 id="pending-title" ref={pendingHeading} tabIndex={-1} className="agents-title">
            Waiting for approval
          </h2>
          <p className="agents-warning">
            {manages
              ? 'Approve only a runner you started yourself.'
              : 'Only an admin can approve a runner.'}{' '}
            Anyone who knows this organization’s ID can ask to pair one.
          </p>
          {pending.isError ? (
            <p className="agents-text" role="alert">
              Requests couldn’t be loaded. They will be read again in a few seconds.
            </p>
          ) : pending.data === undefined ? (
            <Skeleton label="Loading…" />
          ) : pending.data.length === 0 ? (
            <p className="agents-text">No runner is waiting.</p>
          ) : (
            <ul className="agents-pending">
              {pending.data.map((pairing) => (
                <li key={pairing.id} className="agents-pending-item agents-waiting">
                  <span className="agents-name">{pairing.name}</span>
                  <span className="agents-muted">{timeLeft(pairing.expires_at, now)}</span>
                  {manages && (
                    <button
                      type="button"
                      className="agents-button"
                      aria-label={`Approve ${pairing.name}`}
                      onClick={() => {
                        setApproving(pairing);
                      }}
                    >
                      Approve…
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="agents-section" aria-labelledby="runners-title">
          <h2 id="runners-title" ref={runnersHeading} tabIndex={-1} className="agents-title">
            Runners
          </h2>
          {runners.isError ? (
            <p className="agents-text" role="alert">
              Runners couldn’t be loaded. They will be read again shortly.
            </p>
          ) : runners.data === undefined ? (
            <Skeleton label="Loading…" />
          ) : runners.data.length === 0 ? (
            <p className="agents-text">No runners are paired yet.</p>
          ) : (
            <div className="agents-scroll">
              <table className="agents-table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Status</th>
                    <th scope="col">Engines</th>
                    <th scope="col">Working on</th>
                    <th scope="col">Lease</th>
                    <th scope="col">Last seen</th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {runners.data.map((runner) => (
                    <tr key={runner.id}>
                      <th scope="row" className="agents-name">
                        {runner.name}
                      </th>
                      <td>
                        <span className={`agents-status agents-status-${runner.status}`}>
                          {statusLabel(runner.status)}
                        </span>
                        {runner.problem === null ? null : (
                          <p className="agents-problem">{problemLabel(runner.problem)}</p>
                        )}
                      </td>
                      <td>
                        {runner.engines.length === 0 ? (
                          <span className="agents-none">None work</span>
                        ) : (
                          <span className="mono">{engineListText(runner.engines)}</span>
                        )}
                      </td>
                      <td>
                        {runner.current_job === null ? (
                          <span className="agents-none">Nothing</span>
                        ) : (
                          <>
                            <Link
                              to="/projects/$projectId/tickets/$ticketId"
                              params={{
                                projectId: runner.current_job.project_id,
                                ticketId: runner.current_job.ticket_id,
                              }}
                            >
                              <span className="mono">{runner.current_job.ticket_key}</span>{' '}
                              {runner.current_job.ticket_title}
                            </Link>
                            <span className="agents-stage"> · {runner.current_job.stage}</span>
                          </>
                        )}
                      </td>
                      <td className="mono">
                        {runner.current_job === null
                          ? '—'
                          : leaseLeft(runner.current_job.lease_expires_at, now)}
                      </td>
                      <td>
                        <time dateTime={runner.last_seen_at}>
                          {lastSeen(runner.last_seen_at, now)}
                        </time>
                      </td>
                      <td className="agents-actions">
                        {manages && (
                          <button
                            type="button"
                            className="agents-button agents-button-danger"
                            aria-label={`Revoke ${runner.name}`}
                            onClick={() => {
                              setRevoking(runner);
                            }}
                          >
                            Revoke…
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <AgentProfileSection
          organizationId={organization.id}
          runners={runners.data}
          manages={manages}
        />
      </div>
      <ApproveRunnerDialog
        organizationId={organization.id}
        pairing={approving}
        onClose={() => {
          setApproving(undefined);
          afterDialogCloses();
        }}
        onSettled={(message) => {
          afterClose.current = { heading: pendingHeading, announcement: message };
        }}
      />
      <RevokeRunnerDialog
        organizationId={organization.id}
        runner={revoking}
        onClose={() => {
          setRevoking(undefined);
          afterDialogCloses();
        }}
        onRevoked={(message) => {
          afterClose.current = { heading: runnersHeading, announcement: message };
        }}
      />
    </>
  );
}
