import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import type { ProjectImport } from '../api.ts';
import { projectsQueryKey } from '../projects.ts';
import {
  bundleCommand,
  checkBundleFile,
  importNotice,
  percentSent,
  phaseWords,
  refusalOfUpload,
  sizeWords,
} from '../repository-import.ts';
import { uploadBundle } from '../upload-bundle.ts';
import './controls.css';
import './ImportPanel.css';

interface ImportPanelProps {
  readonly organizationId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly imported: ProjectImport;
}

/** Where a person uploads the repository of a project, follows its import, and tries again. */
export function ImportPanel({ imported, projectName, ...place }: ImportPanelProps) {
  const { attempt } = imported;
  const isRunning = attempt?.status === 'running';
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
      {isRunning ? null : <UploadForm maxBytes={imported.max_bytes} {...place} />}
      <p>{importNotice}</p>
    </section>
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
