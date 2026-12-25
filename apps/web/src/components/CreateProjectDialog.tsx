import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type SubmitEvent } from 'react';
import type { NewProject, Project } from '../api.ts';
import {
  checkProject,
  maxProjectNameLength,
  normalizeProjectKey,
  projectKeyHint,
  projectsQueryKey,
  refusalOfCreate,
  seedsQuery,
  suggestProjectKey,
  type ProjectFieldErrors,
} from '../projects.ts';
import './CreateProjectDialog.css';
import { Spinner } from './Spinner.tsx';

// The starting point's radio values that name no seed. A seed's name is letters, digits and dashes.
const emptyRepository = '';
const importedRepository = ':import';

/**
 * The key a submission is sent under. The same project, sent again after a failure, keeps its
 * key, so the server answers the first attempt rather than creating a second project. Any change
 * to the project, or `forget`, starts a new key.
 */
function useIdempotencyKey() {
  const sent = useRef<{ readonly project: string; readonly key: string } | undefined>(undefined);
  return useMemo(
    () => ({
      keyFor: (project: NewProject): string => {
        const fingerprint = JSON.stringify(project);
        if (sent.current?.project !== fingerprint) {
          sent.current = { project: fingerprint, key: globalThis.crypto.randomUUID() };
        }
        return sent.current.key;
      },
      forget: () => {
        sent.current = undefined;
      },
    }),
    [],
  );
}

/**
 * A modal dialog that creates a project of the organization. The browser keeps focus inside it,
 * closes it on Escape, and returns focus to the control that opened it.
 */
export function CreateProjectDialog({
  organizationId,
  isOpen,
  onClose,
  onCreated,
}: {
  readonly organizationId: string;
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onCreated: (project: Project) => void;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const dialog = useRef<HTMLDialogElement>(null);
  const ids = useId();
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [isKeyEdited, setIsKeyEdited] = useState(false);
  const [seed, setSeed] = useState(emptyRepository);
  const [fieldErrors, setFieldErrors] = useState<ProjectFieldErrors>({});
  const [formError, setFormError] = useState<string | undefined>(undefined);
  const idempotencyKey = useIdempotencyKey();
  const seeds = useQuery({ ...seedsQuery(api), enabled: isOpen });

  const create = useMutation({
    mutationFn: (project: NewProject) =>
      api.createProject(organizationId, project, idempotencyKey.keyFor(project)),
    onSuccess: async (answer) => {
      if (answer.kind === 'refused') {
        const refusal = refusalOfCreate(answer);
        if ('field' in refusal) {
          setFieldErrors({ [refusal.field]: refusal.message });
        } else {
          setFormError(refusal.message);
        }
        return;
      }
      idempotencyKey.forget();
      await queryClient.invalidateQueries({ queryKey: projectsQueryKey(organizationId) });
      onCreated(answer.value);
    },
    onError: () => {
      setFormError('The project couldn’t be created. Check your connection and try again.');
    },
  });

  useEffect(() => {
    const element = dialog.current;
    if (element === null) {
      return;
    }
    if (isOpen && !element.open) {
      setName('');
      setKey('');
      setIsKeyEdited(false);
      setSeed(emptyRepository);
      setFieldErrors({});
      setFormError(undefined);
      idempotencyKey.forget();
      element.showModal();
    } else if (!isOpen && element.open) {
      element.close();
    }
  }, [isOpen, idempotencyKey]);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const errors = checkProject({ name, key });
    setFieldErrors(errors);
    setFormError(undefined);
    if (Object.keys(errors).length > 0) {
      const firstInvalid = errors.name === undefined ? 'key' : 'name';
      document.getElementById(`${ids}-${firstInvalid}`)?.focus();
      return;
    }
    create.mutate({
      name: name.trim(),
      key: normalizeProjectKey(key),
      seed: seed === emptyRepository || seed === importedRepository ? undefined : seed,
      isImported: seed === importedRepository,
    });
  }

  const describedBy = (field: 'name' | 'key', hint?: string) =>
    [hint, fieldErrors[field] === undefined ? undefined : `${ids}-${field}-error`]
      .filter((id) => id !== undefined)
      .join(' ') || undefined;

  return (
    <dialog
      ref={dialog}
      className="project-dialog"
      aria-labelledby={`${ids}-title`}
      onClose={onClose}
    >
      <form className="project-form" noValidate onSubmit={submit}>
        <h2 id={`${ids}-title`} className="project-dialog-title">
          Create project
        </h2>
        {formError === undefined ? null : (
          <p className="project-alert" role="alert">
            {formError}
          </p>
        )}
        <div className="project-field">
          <label htmlFor={`${ids}-name`}>Name</label>
          <input
            id={`${ids}-name`}
            className="project-input"
            type="text"
            value={name}
            maxLength={maxProjectNameLength * 2}
            autoComplete="off"
            aria-invalid={fieldErrors.name === undefined ? undefined : true}
            aria-describedby={describedBy('name')}
            onChange={(event) => {
              setName(event.target.value);
              if (!isKeyEdited) {
                setKey(suggestProjectKey(event.target.value));
              }
            }}
          />
          {fieldErrors.name === undefined ? null : (
            <span id={`${ids}-name-error`} className="project-field-error">
              {fieldErrors.name}
            </span>
          )}
        </div>
        <div className="project-field">
          <label htmlFor={`${ids}-key`}>Key</label>
          <input
            id={`${ids}-key`}
            className="project-input mono"
            type="text"
            value={key}
            maxLength={20}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={fieldErrors.key === undefined ? undefined : true}
            aria-describedby={describedBy('key', `${ids}-key-hint`)}
            onChange={(event) => {
              setKey(event.target.value);
              setIsKeyEdited(true);
            }}
          />
          <span id={`${ids}-key-hint`} className="project-hint">
            Short and unique in the organization. {projectKeyHint}
          </span>
          {fieldErrors.key === undefined ? null : (
            <span id={`${ids}-key-error`} className="project-field-error">
              {fieldErrors.key}
            </span>
          )}
        </div>
        <fieldset className="project-starting-points">
          <legend>Starting point</legend>
          <StartingPoint
            value={emptyRepository}
            title="Empty repository"
            description="A repository with a single empty commit."
            checked={seed === emptyRepository}
            onSelect={setSeed}
          />
          <StartingPoint
            value={importedRepository}
            title="Import a repository"
            description="One you already have. You upload it as a git bundle next."
            checked={seed === importedRepository}
            onSelect={setSeed}
          />
          {seeds.data?.map((option) => (
            <StartingPoint
              key={option.name}
              value={option.name}
              title={option.title}
              description={option.description}
              checked={seed === option.name}
              onSelect={setSeed}
            />
          ))}
          {seeds.isError ? (
            <p className="project-hint">Seeds couldn’t be loaded. You can start empty.</p>
          ) : null}
        </fieldset>
        <div className="project-actions">
          <button
            type="button"
            className="project-secondary"
            onClick={() => {
              dialog.current?.close();
            }}
          >
            Cancel
          </button>
          <button type="submit" className="project-primary" disabled={create.isPending}>
            {create.isPending ? <Spinner /> : null}
            {create.isPending ? 'Creating…' : 'Create project'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function StartingPoint({
  value,
  title,
  description,
  checked,
  onSelect,
}: {
  readonly value: string;
  readonly title: string;
  readonly description: string;
  readonly checked: boolean;
  readonly onSelect: (value: string) => void;
}) {
  return (
    <label className="project-starting-point">
      <input
        type="radio"
        name="starting-point"
        value={value}
        checked={checked}
        onChange={() => {
          onSelect(value);
        }}
      />
      <span className="project-starting-point-text">
        <span className="project-starting-point-title">{title}</span>
        <span className="project-hint">{description}</span>
      </span>
    </label>
  );
}
