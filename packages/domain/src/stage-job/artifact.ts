// The small text documents an agent attaches to its run, such as a test report or its notes.
import {
  ArtifactId,
  err,
  ok,
  type Clock,
  type DomainError,
  type IdGenerator,
  type Result,
} from '@crewboard/kernel';
import type { AgentEventPayload } from '../capability/decision.ts';
import { agentEventPayload } from './agent-event.ts';
import type { LeasedStageJob } from './stage-job.ts';
import { utf8Bytes } from './utf8.ts';

/** The longest artifact name, in Unicode code points, as the database checks it. */
export const maxArtifactNameLength = 200;
export const maxArtifactsPerJob = 20;

/** A document as the agent sent it, once it keeps the rules. */
export interface ArtifactDraft {
  readonly name: string;
  readonly text: string;
  /** The text's size in UTF-8. */
  readonly bytes: number;
}

export interface Artifact extends ArtifactDraft {
  readonly id: ArtifactId;
  readonly attachedAtEpochMs: number;
}

/** A document that breaks the rules; `message` says which. */
export type InvalidArtifact = DomainError<'InvalidArtifact'>;

/** The job holds as many artifacts as it may. */
export type ArtifactLimitReached = DomainError<'ArtifactLimitReached'>;

/** Recorded when an agent attaches a document. Its name is the agent's words, so it stays out. */
export interface ArtifactAttached {
  readonly type: 'ArtifactAttached';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: AgentEventPayload & { readonly artifactId: ArtifactId };
}

function invalid(message: string): Result<never, InvalidArtifact> {
  return err({ code: 'InvalidArtifact', message });
}

/** Parses a document: a name of 1 to 200 characters, and text of 1 to `maxBytes` bytes. */
export function parseArtifactDraft(
  input: { readonly name: string; readonly text: string },
  maxBytes: number,
): Result<ArtifactDraft, InvalidArtifact> {
  const name = input.name.normalize('NFC').trim();
  const length = Array.from(name).length;
  if (length === 0 || length > maxArtifactNameLength || /\p{Cc}/u.test(name)) {
    return invalid(
      `An artifact’s name must be 1 to ${String(maxArtifactNameLength)} characters, without control characters.`,
    );
  }
  const bytes = utf8Bytes(input.text);
  if (bytes === 0 || bytes > maxBytes) {
    return invalid(`An artifact’s text must be 1 to ${String(maxBytes)} bytes.`);
  }
  if (input.text.includes('\0')) {
    return invalid('An artifact must be text: it holds a NUL character.');
  }
  return ok({ name, text: input.text, bytes });
}

/** Refuses another artifact once the job holds as many as it may. */
export function admitArtifact(storedArtifacts: number): Result<undefined, ArtifactLimitReached> {
  return storedArtifacts < maxArtifactsPerJob
    ? ok(undefined)
    : err({
        code: 'ArtifactLimitReached',
        message: `A job holds at most ${String(maxArtifactsPerJob)} artifacts.`,
      });
}

/** The document attached to the run that holds the job's lease, and the event that records it. */
export function attachArtifact(
  job: LeasedStageJob,
  draft: ArtifactDraft,
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
): { readonly artifact: Artifact; readonly event: ArtifactAttached } {
  const artifact = {
    ...draft,
    id: ArtifactId.generate(deps.ids),
    attachedAtEpochMs: deps.clock.nowEpochMs(),
  };
  return {
    artifact,
    event: {
      type: 'ArtifactAttached',
      version: 1,
      occurredAtEpochMs: artifact.attachedAtEpochMs,
      payload: { ...agentEventPayload(job), artifactId: artifact.id },
    },
  };
}
