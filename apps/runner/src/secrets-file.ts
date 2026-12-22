// The operator's file of secrets for engines (ADR 0046): a JSON object of variable names to values,
// such as {"EXAMPLE_API_KEY":"..."}. An engine gets those its pass_env names, and no other program
// gets any. What this file answers about a bad one says where the fault is and never repeats what is
// written there, not even a name: someone may have swapped the two.
import { err, ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import { readPrivateFile, type PrivateFileOptions } from './private-file.ts';
import { minSecretLength } from './redact.ts';

/** Each secret's value, by the name of its variable. */
export type EngineSecrets = ReadonlyMap<string, string>;

export interface InvalidSecretsFile {
  readonly code: 'InvalidSecretsFile';
  readonly message: string;
}

const fileSchema = z.record(z.string(), z.string());
const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;

const invalid = (message: string) => err({ code: 'InvalidSecretsFile' as const, message });

/** Parses the file's text. `host` is the runner's environment, which may not name a secret too. */
export function parseSecrets(
  text: string,
  host: Readonly<Record<string, string | undefined>>,
): Result<EngineSecrets, InvalidSecretsFile> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text around the fault.
    return invalid('The file is not valid JSON.');
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    return invalid('The file must be a JSON object of variable names to values, each a string.');
  }
  const secrets = Object.entries(parsed.data);
  for (const [index, [name, value]] of secrets.entries()) {
    const where = `Entry ${String(index + 1)}`;
    if (!variableName.test(name)) {
      return invalid(`${where}: its name is not a variable name.`);
    }
    if (name.toUpperCase().startsWith('CREWBOARD_')) {
      return invalid(`${where} is the runner’s own variable; an engine never gets those.`);
    }
    if (value.trim().length < minSecretLength) {
      return invalid(
        `${where}: its value is shorter than ${String(minSecretLength)} characters, too short to be kept out of what the runner reports without removing ordinary words.`,
      );
    }
    if ((host[name] ?? '') !== '') {
      // Safe to name: it is the name of a variable that is set.
      return invalid(
        `${name} is also set in the runner’s environment. Set it in one place, so it is clear which value is used.`,
      );
    }
  }
  return ok(new Map(secrets));
}

/** Reads the file; without one there are no secrets. */
export async function readSecretsFile(
  path: string | undefined,
  host: Readonly<Record<string, string | undefined>>,
  options: PrivateFileOptions = {},
): Promise<Result<EngineSecrets, InvalidSecretsFile>> {
  if (path === undefined) {
    return ok(new Map());
  }
  let read;
  try {
    read = await readPrivateFile(path, options);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
    return invalid(`The file cannot be read (${code}).`);
  }
  if (!read.ok) {
    switch (read.error.kind) {
      case 'readable-by-others':
        return invalid(
          `Other users can read the file (mode ${read.error.mode.toString(8)}). Its secrets may have leaked: replace them, and run chmod 600 on the file.`,
        );
      case 'owned-by-another-user':
        return invalid('The file belongs to another user than the one the runner runs as.');
    }
  }
  return read.value === undefined
    ? invalid('There is no such file.')
    : parseSecrets(read.value, host);
}
