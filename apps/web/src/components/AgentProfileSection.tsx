import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useId, useRef, useState, type SubmitEvent } from 'react';
import {
  agentProfileQuery,
  agentProfileQueryKey,
  agentRoles,
  engineListText,
  isRoleWaiting,
  offeredEngines,
  parseEngineList,
  refusalOfProfileEdit,
  roleWords,
  typedEngines,
  type AgentRole,
} from '../agent-profile.ts';
import type { AgentProfile, Runner } from '../api.ts';
import {
  limitsText,
  parseLimits,
  typedLimits,
  type LimitError,
  type TypedLimits,
} from '../role-limits.ts';
import { RoleLimitFields } from './RoleLimitFields.tsx';
import { Skeleton } from './Skeleton.tsx';
import { Spinner } from './Spinner.tsx';

/** Which engines may fill each role, and what a run may use: everyone in the organization reads it, admins edit it. */
export function AgentProfileSection({
  organizationId,
  runners,
  manages,
}: {
  readonly organizationId: string;
  /** The paired runners, once they are read. */
  readonly runners: readonly Runner[] | undefined;
  /** Whether to offer editing; the server enforces it. */
  readonly manages: boolean;
}) {
  const { api } = useRouteContext({ from: '__root__' });
  const profile = useQuery(agentProfileQuery(api, organizationId));
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  /** Back to reading: focus goes to the heading, since the form and its buttons are gone. */
  const finish = (announcement: string) => {
    setEditing(false);
    setSaved(announcement);
    heading.current?.focus();
  };
  return (
    <section className="agents-section" aria-labelledby="engines-title">
      <h2 id="engines-title" ref={heading} tabIndex={-1} className="agents-title">
        Engines for each role
      </h2>
      <p className="agents-text">
        A runner offers its engines by name. A job goes to a runner with one of its role’s engines,
        and runs with the first of them that runner has.
      </p>
      <p className={saved === '' ? 'visually-hidden' : 'agents-confirmed'} role="status">
        {saved}
      </p>
      {profile.isError ? (
        <p className="agents-text" role="alert">
          The engines couldn’t be loaded. Reload the page to try again.
        </p>
      ) : profile.data === undefined ? (
        <Skeleton label="Loading…" />
      ) : editing ? (
        <ProfileForm
          organizationId={organizationId}
          profile={profile.data}
          offered={offeredEngines(runners ?? [])}
          onDone={finish}
        />
      ) : (
        <>
          <dl className="agents-roles">
            {agentRoles.map((role) => (
              <div key={role}>
                <dt>{roleWords[role].name}</dt>
                <dd>
                  <span className="mono">{engineListText(profile.data[role])}</span>
                  {runners !== undefined && isRoleWaiting(profile.data[role], runners) ? (
                    <span className="agents-muted"> · No paired runner has this yet</span>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
          <h3 className="agents-subtitle">What one run may use</h3>
          <p className="agents-text">
            The runner stops an agent that goes past any of these. A stage’s own timeout may give it
            less time.
          </p>
          <dl className="agents-roles">
            {agentRoles.map((role) => (
              <div key={role}>
                <dt>{roleWords[role].name}</dt>
                <dd>{limitsText(profile.data.limits[role])}</dd>
              </div>
            ))}
          </dl>
          {manages ? (
            <button
              type="button"
              className="agents-button agents-edit"
              onClick={() => {
                setSaved('');
                setEditing(true);
              }}
            >
              Edit engines
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

type Typed = Readonly<Record<AgentRole, string>>;
type Errors = Readonly<Partial<Record<AgentRole, string>>>;
type LimitErrors = Readonly<Partial<Record<AgentRole, LimitError>>>;

function limitsAsTyped({ limits }: AgentProfile): Readonly<Record<AgentRole, TypedLimits>> {
  return {
    planner: typedLimits(limits.planner),
    builder: typedLimits(limits.builder),
    qa: typedLimits(limits.qa),
  };
}

function ProfileForm({
  organizationId,
  profile,
  offered,
  onDone,
}: {
  readonly organizationId: string;
  readonly profile: AgentProfile;
  readonly offered: readonly string[];
  /** Called when editing ends, with what to announce: empty when it was cancelled. */
  readonly onDone: (announcement: string) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const ids = useId();
  const [typed, setTyped] = useState<Typed>(() => typedEngines(profile));
  // The revision the fields were filled from: the page may read a newer one while they are edited.
  const [revision, setRevision] = useState(profile.revision);
  const [errors, setErrors] = useState<Errors>({});
  const [typedLimit, setTypedLimit] = useState(() => limitsAsTyped(profile));
  const [limitErrors, setLimitErrors] = useState<LimitErrors>({});
  const [formError, setFormError] = useState<string | undefined>(undefined);
  // The same edit, sent again after a failure, keeps its key, so a retry is answered as before.
  const sent = useRef<{ readonly edit: string; readonly key: string } | undefined>(undefined);

  const save = useMutation({
    mutationFn: (edited: AgentProfile) => {
      const edit = JSON.stringify(edited);
      if (sent.current?.edit !== edit) {
        sent.current = { edit, key: globalThis.crypto.randomUUID() };
      }
      return api.updateAgentProfile(organizationId, edited, sent.current.key);
    },
    onSuccess: async (answer) => {
      if (answer.kind === 'ok') {
        queryClient.setQueryData(agentProfileQueryKey(organizationId), answer.value);
        onDone('Engines saved.');
        return;
      }
      if (answer.code === 'AgentProfileChanged') {
        const current = await api.agentProfile(organizationId);
        queryClient.setQueryData(agentProfileQueryKey(organizationId), current);
        setTyped(typedEngines(current));
        setTypedLimit(limitsAsTyped(current));
        setRevision(current.revision);
      }
      setFormError(refusalOfProfileEdit(answer));
    },
    onError: () => {
      setFormError('The engines couldn’t be saved. Check your connection and try again.');
    },
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(undefined);
    const [planner, builder, qa] = [
      parseEngineList(typed.planner),
      parseEngineList(typed.builder),
      parseEngineList(typed.qa),
    ];
    setErrors({
      ...(planner.ok ? {} : { planner: planner.message }),
      ...(builder.ok ? {} : { builder: builder.message }),
      ...(qa.ok ? {} : { qa: qa.message }),
    });
    const limits = {
      planner: parseLimits(typedLimit.planner),
      builder: parseLimits(typedLimit.builder),
      qa: parseLimits(typedLimit.qa),
    };
    setLimitErrors({
      ...(limits.planner.ok ? {} : { planner: limits.planner }),
      ...(limits.builder.ok ? {} : { builder: limits.builder }),
      ...(limits.qa.ok ? {} : { qa: limits.qa }),
    });
    if (
      planner.ok &&
      builder.ok &&
      qa.ok &&
      limits.planner.ok &&
      limits.builder.ok &&
      limits.qa.ok
    ) {
      save.mutate({
        revision,
        planner: [...planner.engines],
        builder: [...builder.engines],
        qa: [...qa.engines],
        limits: {
          planner: limits.planner.limits,
          builder: limits.builder.limits,
          qa: limits.qa.limits,
        },
      });
      return;
    }
    // The first field that is wrong, in the order the form shows them.
    const engines = { planner, builder, qa };
    for (const role of agentRoles) {
      const checked = limits[role];
      if (!engines[role].ok || !checked.ok) {
        const field = engines[role].ok && !checked.ok ? `${role}-${checked.limit}` : role;
        document.getElementById(`${ids}-${field}`)?.focus();
        return;
      }
    }
  }

  return (
    <form className="agents-form" noValidate onSubmit={submit}>
      <p id={`${ids}-hint`} className="agents-muted">
        Separate names with commas, the preferred first.{' '}
        {offered.length === 0
          ? 'No paired runner offers an engine now.'
          : `Your runners offer: ${engineListText(offered)}.`}
      </p>
      {formError === undefined ? null : (
        <p className="agents-form-error" role="alert">
          {formError}
        </p>
      )}
      {agentRoles.map((role, index) => {
        const error = errors[role];
        const field = `${ids}-${role}`;
        return (
          <div key={role} className="agents-field">
            <label htmlFor={field}>{roleWords[role].name}</label>
            <span id={`${field}-does`} className="agents-muted">
              {roleWords[role].does}
            </span>
            <input
              id={field}
              className="agents-input mono"
              type="text"
              value={typed[role]}
              // The form replaces the button that opened it, which had focus.
              autoFocus={index === 0}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={error === undefined ? undefined : true}
              aria-describedby={`${field}-does ${ids}-hint${error === undefined ? '' : ` ${field}-error`}`}
              onChange={(event) => {
                setTyped({ ...typed, [role]: event.target.value });
              }}
            />
            {error === undefined ? null : (
              <span id={`${field}-error`} className="agents-field-error">
                {error}
              </span>
            )}
            <RoleLimitFields
              field={field}
              name={roleWords[role].name}
              typed={typedLimit[role]}
              error={limitErrors[role]}
              onType={(limit, text) => {
                setTypedLimit({
                  ...typedLimit,
                  [role]: { ...typedLimit[role], [limit]: text },
                });
              }}
            />
          </div>
        );
      })}
      <div className="agents-form-actions">
        <button
          type="button"
          className="agents-button"
          onClick={() => {
            onDone('');
          }}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="agents-button agents-button-primary"
          disabled={save.isPending}
        >
          {save.isPending ? <Spinner /> : null}
          {save.isPending ? 'Saving…' : 'Save engines'}
        </button>
      </div>
    </form>
  );
}
