// The engines this runner can start (ADR 0043). An engine is a name for an agent's command: the
// operator lists them in a file on the runner's machine. The server learns names only. The
// command, its arguments, and the variables it gets and their values stay here: they never go into
// a request, and what this file logs or answers about a bad engine never repeats a value.
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  maxRunnerEngines,
  parseEngineName,
  simulatedEngine,
  type EngineName,
} from '@crewboard/domain';
import { err, ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import { allowlistedEnvironment } from './programs.ts';
import type { EngineSecrets } from './secrets-file.ts';

type Environment = Readonly<Record<string, string | undefined>>;
type Command = readonly [string, ...string[]];

/** An engine as the configuration file describes it, not yet checked against the machine. */
export interface ConfiguredEngine {
  readonly name: EngineName;
  /** The program and its arguments, started without a shell. */
  readonly command: Command;
  /**
   * Variables it gets besides the base ones, such as its own API key's: from the runner's secrets
   * file, or else from its environment.
   */
  readonly passEnv: readonly string[];
  /** The addresses it may reach from the sandbox, each `host:port` in lower case (ADR 0045). */
  readonly allowHosts: readonly string[];
}

/** Where a program is on the machine that will run it; undefined if nowhere. */
export type LocateProgram = (program: string) => Promise<string | undefined>;

export interface EngineKey {
  readonly variable: string;
  readonly value: string;
}

/** An engine whose program and variables this machine has. */
export interface StartableEngine {
  readonly name: EngineName;
  readonly command: Command;
  readonly env: Readonly<Record<string, string>>;
  /** The simulated agent, which is crewboard's own: what it says about itself may be reported. */
  readonly builtIn: boolean;
  /** What must never leave the runner: parts of the command, and the values of its variables. */
  readonly secrets: readonly string[];
  /** The variables it was given by name, whose values no change of a run may hold (ADR 0046). */
  readonly keys: readonly EngineKey[];
  readonly allowHosts: readonly string[];
}

const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const pathSeparator = /[/\\]/;
/** A name or an IPv4 address, and a port. No wildcard: each address is one the operator chose. */
const hostAndPort = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?:([1-9]\d{0,4})$/;

const fileSchema = z.strictObject({
  engines: z
    .array(
      z.strictObject({
        name: z.string(),
        command: z.array(z.string().min(1)).min(1),
        pass_env: z.array(z.string()).default([]),
        allow_hosts: z.array(z.string()).max(64).default([]),
      }),
    )
    // One less than a runner may report: the simulated agent is always there too.
    .max(maxRunnerEngines - 1),
});

/** A fault in the configuration file, saying where it is and never what is written there. */
export interface InvalidEngineFile {
  readonly code: 'InvalidEngineFile';
  readonly message: string;
}

const invalid = (message: string) => err({ code: 'InvalidEngineFile' as const, message });

/** Parses the runner's file: `{"engines":[{"name","command","pass_env","allow_hosts"}]}`. */
export function parseEngineFile(
  text: string,
): Result<readonly ConfiguredEngine[], InvalidEngineFile> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text around the fault.
    return invalid('The file is not valid JSON.');
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    const places = parsed.error.issues.map((issue) => {
      const where = issue.path.map(String).join('.') || 'the file';
      return issue.code === 'unrecognized_keys'
        ? `${where} has a field that is not known`
        : `${where} is missing, empty, too long or of the wrong type`;
    });
    return invalid(
      `${[...new Set(places)].join('; ')}. Each engine has a name, a command (a list of the program and its arguments) and, if it needs any, pass_env (a list of variable names) and allow_hosts (a list of host:port).`,
    );
  }
  const engines: ConfiguredEngine[] = [];
  for (const [index, entry] of parsed.data.engines.entries()) {
    const where = `engines.${String(index)}`;
    const name = parseEngineName(entry.name);
    if (!name.ok) {
      return invalid(`${where}.name: ${name.error.message}`);
    }
    if (name.value === simulatedEngine) {
      return invalid(`${where}.name: ${simulatedEngine} is the built-in simulated agent’s name.`);
    }
    if (engines.some((engine) => engine.name === name.value)) {
      return invalid(`${where}.name: ${name.value} is listed twice.`);
    }
    const [program, ...args] = entry.command;
    if (program === undefined) {
      return invalid(`${where}.command is empty.`);
    }
    // It would be looked for in the job's workspace, which an agent writes to.
    if (!isAbsolute(program) && pathSeparator.test(program)) {
      return invalid(
        `${where}.command: the program must be an absolute path or a bare name found on PATH.`,
      );
    }
    for (const [at, variable] of entry.pass_env.entries()) {
      if (!variableName.test(variable)) {
        return invalid(`${where}.pass_env.${String(at)} is not a variable name.`);
      }
      if (variable.toUpperCase().startsWith('CREWBOARD_')) {
        return invalid(
          `${where}.pass_env.${String(at)} is the runner’s own variable; an engine never gets those.`,
        );
      }
    }
    const allowHosts = entry.allow_hosts.map((address) => address.toLowerCase());
    for (const [at, address] of allowHosts.entries()) {
      if (Number(hostAndPort.exec(address)?.[2] ?? 65_536) > 65_535) {
        return invalid(
          `${where}.allow_hosts.${String(at)} is not a host and a port, such as api.example.com:443.`,
        );
      }
    }
    engines.push({
      ...{ name: name.value, command: [program, ...args], passEnv: entry.pass_env, allowHosts },
    });
  }
  return ok(engines);
}

/** Reads the configuration file; without one, no engine is configured. */
export async function readEngineFile(
  path: string | undefined,
): Promise<Result<readonly ConfiguredEngine[], InvalidEngineFile>> {
  if (path === undefined) {
    return ok([]);
  }
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
    return invalid(`The file cannot be read (${code}).`);
  }
  return parseEngineFile(text);
}

export interface EngineLog {
  warn(details: Record<string, unknown>, message: string): void;
}

/**
 * The engine as it can be started where `place` says, this machine or the sandbox. One whose program is not there, or whose variable is
 * not set, is left out and the log says why, naming the variable and never its value.
 */
export async function checkEngine(
  engine: ConfiguredEngine,
  host: Environment,
  log: EngineLog,
  place: {
    readonly locate: LocateProgram;
    readonly baseEnvironment?: readonly string[] | undefined;
  },
  secrets: EngineSecrets = new Map(),
): Promise<StartableEngine | undefined> {
  const leaveOut = (details: Record<string, unknown>, why: string) => {
    log.warn({ engine: engine.name, ...details }, `not offering this engine: ${why}`);
    return undefined;
  };
  const given = Object.fromEntries(
    engine.passEnv.map((name) => [name, secrets.get(name) ?? host[name] ?? '']),
  );
  const unset = engine.passEnv.filter((name) => given[name] === '');
  if (unset.length > 0) {
    leaveOut({ variables: unset }, 'variables it is given are not set');
    return;
  }
  const [program, ...args] = engine.command;
  const path = await place.locate(program);
  if (path === undefined) {
    leaveOut({}, 'its program is not where engines run, or may not be run');
    return;
  }
  const keys = Object.entries(given).map(([variable, value]) => ({ variable, value }));
  return {
    name: engine.name,
    command: [path, ...args],
    env: {
      ...allowlistedEnvironment(host, [], place.baseEnvironment),
      ...allowlistedEnvironment(given, engine.passEnv, []),
    },
    builtIn: false,
    secrets: [...new Set([...engine.command, path, ...keys.map(({ value }) => value)])],
    keys,
    allowHosts: engine.allowHosts,
  };
}

/** The engines the runner offers now. One that fails to start is dropped until it restarts. */
export interface EngineSet {
  /** What to tell the server with each claim. */
  names(): readonly EngineName[];
  /** The engine a claimed job names; undefined for one the runner does not offer. */
  find(name: string): StartableEngine | undefined;
  /** Stops offering the engine, so a broken one cannot claim job after job and fail them all. */
  drop(name: EngineName): void;
}

export function createEngineSet(engines: readonly StartableEngine[]): EngineSet {
  const offered = new Map<string, StartableEngine>(engines.map((engine) => [engine.name, engine]));
  return {
    names: () => [...offered.values()].map((engine) => engine.name).toSorted(),
    find: (name) => offered.get(name),
    drop: (name) => {
      offered.delete(name);
    },
  };
}
