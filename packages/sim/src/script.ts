// The session scripts the simulated agent replays (ADR 0005): what it says, what it thinks, which
// files it writes through the client, which of the board's tools it calls, and how its turn ends. Scripts are data, parsed with Zod
// once, so a script that would make the agent misbehave is refused before any session starts.
import { err, ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** How a script's turn ends: an ACP stop reason. `cancelled` comes only from the client. */
export const scriptEndReasons = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'] as const;
export type ScriptEndReason = (typeof scriptEndReasons)[number];

/** A script's ID, as a prompt names it: lowercase letters, digits and hyphens. */
const scriptIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, 'must be a lowercase script ID');

const maxTextLength = 100_000;
const maxFileBytes = 1024 * 1024;

/**
 * A path inside the session's folder, with forward slashes: never absolute, never a drive, and no
 * `.` or `..` segment, so a write can never leave the folder the client gave the session.
 */
const relativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((path) => hasOnlyPathCharacters(path), 'must not hold control characters, \\ or :')
  .refine(
    (path) =>
      path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
    'must be a relative path without empty, . or .. segments',
  );

function hasOnlyPathCharacters(path: string): boolean {
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || char === '\\' || char === ':') {
      return false;
    }
  }
  return true;
}

const textSchema = z.string().min(1).max(maxTextLength);

const stepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), text: textSchema }),
  z.strictObject({ kind: z.literal('thought'), text: textSchema }),
  z.strictObject({
    kind: z.literal('write_file'),
    path: relativePathSchema,
    content: z
      .string()
      .refine(
        (content) => new TextEncoder().encode(content).length <= maxFileBytes,
        'is over 1 MiB',
      ),
  }),
  // Calls a tool of the MCP server the client named in session/new. A refused call does not end
  // the turn: a real agent reads the error and goes on.
  z.strictObject({
    kind: z.literal('call_tool'),
    tool: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'must be a lowercase tool name'),
    arguments: z.record(z.string(), z.json()),
  }),
]);

const stepsSchema = z.array(stepSchema).max(1000);

const sessionScriptSchema = z.strictObject({
  id: scriptIdSchema,
  steps: stepsSchema,
  // Played instead of `steps` when the session is a QA stage's.
  qa: stepsSchema.optional(),
  // Played instead of `steps` on a stage's first attempt, so a script can fail and then pass.
  first_attempt: stepsSchema.optional(),
  end: z.enum(scriptEndReasons),
});

export type ScriptStep = z.infer<typeof stepSchema>;
export type SessionScript = z.infer<typeof sessionScriptSchema>;

/** What the client says about the job a session works for (ADR 0040). */
export interface SessionStage {
  readonly stage: string | undefined;
  readonly attempt: number | undefined;
}

/** The steps a session plays: the script's variant for its stage and attempt, if it has one. */
export function stepsFor(
  script: SessionScript,
  { stage, attempt }: SessionStage,
): readonly ScriptStep[] {
  if (stage === 'qa') {
    return script.qa ?? script.steps;
  }
  return attempt === 1 ? (script.first_attempt ?? script.steps) : script.steps;
}

/** The script is not one the simulated agent can replay; `message` says where and why. */
export interface InvalidSessionScript {
  readonly code: 'InvalidSessionScript';
  readonly message: string;
}

function invalid(error: z.ZodError): InvalidSessionScript {
  const [issue] = error.issues;
  const where = issue === undefined || issue.path.length === 0 ? 'script' : issue.path.join('.');
  return {
    code: 'InvalidSessionScript',
    message: `${where} ${issue?.message ?? 'is invalid'}`,
  };
}

/** Parses one script. */
export function parseSessionScript(input: unknown): Result<SessionScript, InvalidSessionScript> {
  const parsed = sessionScriptSchema.safeParse(input);
  return parsed.success ? ok(parsed.data) : err(invalid(parsed.error));
}

/** The scripts an agent can replay, by ID. */
export type ScriptCatalogue = ReadonlyMap<string, SessionScript>;

/** Parses a set of scripts, refusing two with one ID. */
export function parseScriptCatalogue(
  inputs: readonly unknown[],
): Result<ScriptCatalogue, InvalidSessionScript> {
  const scripts = new Map<string, SessionScript>();
  for (const [index, input] of inputs.entries()) {
    const script = parseSessionScript(input);
    if (!script.ok) {
      return err({ ...script.error, message: `scripts.${String(index)}: ${script.error.message}` });
    }
    if (scripts.has(script.value.id)) {
      return err({
        code: 'InvalidSessionScript',
        message: `scripts.${String(index)}: the ID ${script.value.id} is used twice`,
      });
    }
    scripts.set(script.value.id, script.value);
  }
  return ok(scripts);
}
