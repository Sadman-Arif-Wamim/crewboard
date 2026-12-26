import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { ProjectImport } from '../api.ts';
import { projectsQueryKey } from '../projects.ts';
import {
  bundleCommand,
  checkBundleFile,
  percentSent,
  phaseWords,
  refusalOfUpload,
  refusalOfUrl,
  sizeWords,
} from '../repository-import.ts';
import { checkRepositoryUrl, hostList } from '../repository-url.ts';
import { uploadBundle } from '../upload-bundle.ts';
import { ImportNotice } from './ImportNotice.tsx';
import './controls.css';
import './ImportPanel.css';

interface ImportPanelProps {
  readonly organizationId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly imported: ProjectImport;
}

/** Where a person brings the repository of a project, follows its import, and tries again. */
export function ImportPanel({ imported, projectName, ...place }: ImportPanelProps) {
  const { attempt } = imported;
  const isRunning = attempt?.status === 'running';
  const hosts = imported.allowed_hosts;
  return (
    <section className="import-panel" aria-labelledby="import-title">
      <h2 id="import-title" className="import-title">
        {isRunning ? 'Importing the repository' : 'Import a repository'}
      </h2>
      {/* Polite, so each step and the end of an import are announced without a reload. */}
      <div aria-live="polite">
        {isRunning ? (
          <p>
            {phaseWords(attempt.phase)} This page updates when {projectName} is ready.
          </p>
        ) : null}
        {attempt?.status === 'failed' ? (
          <p className="import-problem">The import failed. {attempt.message}</p>
        ) : null}
      </div>
      {attempt === null || attempt.url === null ? null : (
        <p className="import-address">Address: {attempt.url}</p>
      )}
      {/* Outside the live region: a number that changes all the time would be read out each time. */}
      {isRunning && attempt.phase === 'fetching' && attempt.bytes > 0 ? (
        <p>{sizeWords(attempt.bytes)} received so far.</p>
      ) : null}
      {isRunning ? null : hosts.length === 0 ? (
        <UploadForm maxBytes={imported.max_bytes} {...place} />
      ) : (
        <>
          <h3 className="import-way">From an address</h3>
          <UrlForm allowedHosts={hosts} maxBytes={imported.max_bytes} {...place} />
          <h3 className="import-way">From a file</h3>
          <UploadForm maxBytes={imported.max_bytes} {...place} />
        </>
      )}
      <ImportNotice organizationId={place.organizationId} />
    </section>
  );
}

/** Shown only when the operator listed hosts to import from. */
function UrlForm({
  organizationId,
  projectId,
  allowedHosts,
  maxBytes,
}: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly allowedHosts: readonly string[];
  readonly maxBytes: number;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const id = useId();
  const [address, setAddress] = useState('');
  const [problem, setProblem] = useState<string | undefined>(undefined);
  // Kept while the outcome of sending this address is unknown; any answer ends it.
  const idempotencyKey = useRef<string | undefined>(undefined);

  const start = useMutation({
    mutationFn: (url: string) => {
      idempotencyKey.current ??= globalThis.crypto.randomUUID();
      return api.importFromUrl(organizationId, projectId, url, idempotencyKey.current);
    },
    onSuccess: async (answer) => {
      idempotencyKey.current = undefined;
      if (answer.kind === 'refused') {
        setProblem(refusalOfUrl(answer));
      }
      await queryClient.invalidateQueries({ queryKey: projectsQueryKey(organizationId) });
    },
    onError: () => {
      setProblem('The address couldn’t be sent. Check your connection and try again.');
    },
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const refused = checkRepositoryUrl(address, allowedHosts);
    setProblem(refused);
    if (refused !== undefined) {
      document.getElementById(`${id}-address`)?.focus();
      return;
    }
    start.mutate(address.trim());
  }

  return (
    <form className="import-form" noValidate onSubmit={submit}>
      <label htmlFor={`${id}-address`}>Repository address</label>
      <input
        id={`${id}-address`}
        className="import-address-input"
        type="text"
        inputMode="url"
        // Off, so the browser does not keep an address that was typed with a password in it.
        autoComplete="off"
        spellCheck={false}
        value={address}
        disabled={start.isPending}
        aria-invalid={problem === undefined ? undefined : true}
        aria-describedby={`${id}-hint${problem === undefined ? '' : ` ${id}-problem`}`}
        onChange={(event) => {
          setAddress(event.target.value);
          setProblem(undefined);
          idempotencyKey.current = undefined;
        }}
      />
      <span id={`${id}-hint`}>
        A public repository on {hostList(allowedHosts)}, at most {sizeWords(maxBytes)}. Only its
        default branch is imported.
      </span>
      {problem === undefined ? null : (
        <p id={`${id}-problem`} className="import-problem" role="alert">
          {problem}
        </p>
      )}
      <button type="submit" className="control-primary" disabled={start.isPending}>
        {start.isPending ? 'Sending…' : 'Import from address'}
      </button>
    </form>
  );
}

function UploadForm({
  organizationId,
  projectId,
  maxBytes,
}: {
  readonly organizationId: string;
  readonly projectId: string;
  readonly maxBytes: number;
}) {
  const { queryClient } = useRouteContext({ from: '__root__' });
  const id = useId();
  const [file, setFile] = useState<File | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [percent, setPercent] = useState(0);
  // Kept while the outcome of sending this file is unknown; any answer ends it.
  const idempotencyKey = useRef<string | undefined>(undefined);
  const leaving = useRef<AbortController | undefined>(undefined);
  useEffect(
    () => () => {
      leaving.current?.abort();
    },
    [],
  );

  const upload = useMutation({
    mutationFn: (chosen: File) => {
      idempotencyKey.current ??= globalThis.crypto.randomUUID();
      leaving.current = new AbortController();
      return uploadBundle({
        ...{ organizationId, projectId, file: chosen, idempotencyKey: idempotencyKey.current },
        onProgress: (sent, total) => {
          setPercent(percentSent(sent, total));
        },
        signal: leaving.current.signal,
      });
    },
    onSuccess: async (answer) => {
      idempotencyKey.current = undefined;
      if (answer.kind === 'refused') {
        setProblem(refusalOfUpload(answer));
      }
      await queryClient.invalidateQueries({ queryKey: projectsQueryKey(organizationId) });
    },
    onError: () => {
      setProblem('The file couldn’t be sent. Check your connection and try again.');
    },
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const refused = checkBundleFile(file, maxBytes);
    setProblem(refused);
    if (refused !== undefined || file === undefined) {
      document.getElementById(`${id}-file`)?.focus();
      return;
    }
    setPercent(0);
    upload.mutate(file);
  }

  return (
    <>
      <p>In your repository, make a file of its main branch and history:</p>
      <code className="import-command">{bundleCommand}</code>
      <form className="import-form" noValidate onSubmit={submit}>
        <label htmlFor={`${id}-file`}>Bundle file</label>
        <input
          id={`${id}-file`}
          type="file"
          disabled={upload.isPending}
          aria-invalid={problem === undefined ? undefined : true}
          aria-describedby={`${id}-hint${problem === undefined ? '' : ` ${id}-problem`}`}
          onChange={(event) => {
            setFile(event.target.files?.[0]);
            setProblem(undefined);
            idempotencyKey.current = undefined;
          }}
        />
        <span id={`${id}-hint`}>
          At most {sizeWords(maxBytes)}. Other branches and tags are left out.
        </span>
        {problem === undefined ? null : (
          <p id={`${id}-problem`} className="import-problem" role="alert">
            {problem}
          </p>
        )}
        {upload.isPending ? (
          <>
            <progress
              className="import-progress"
              aria-label="Uploading the bundle"
              value={percent}
              max={100}
            />
            <p>{String(percent)}% sent. Keep this page open until the file has arrived.</p>
          </>
        ) : null}
        <button type="submit" className="control-primary" disabled={upload.isPending}>
          {upload.isPending ? 'Uploading…' : 'Import'}
        </button>
      </form>
    </>
  );
}
