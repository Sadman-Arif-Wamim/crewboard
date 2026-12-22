// Where a job's programs run (ADR 0045): in the sandbox, or on the runner's own machine. Without a
// sandbox only the built-in simulated agent runs, unless the operator chose otherwise with a setting
// whose name says it is unsafe.
import type { EngineLog, LocateProgram, StartableEngine } from '../engines.ts';
import { findProgram } from '../find-program.ts';
import { allowlistedEnvironment, startProgram, type StartProgram } from '../programs.ts';
import type { Sandbox } from './client.ts';
import { openGateway } from './gateway.ts';

type Environment = Readonly<Record<string, string | undefined>>;

/** An engine's surroundings for one run. */
export interface EngineRun {
  /** Variables to add to the engine's own. */
  readonly env: Readonly<Record<string, string>>;
  /** Where its agent reaches the board's tools from there. */
  readonly toolsUrl: string;
  close(): Promise<void>;
}

export interface ProgramPlace {
  readonly start: StartProgram;
  /** The host variables every program gets; none in the sandbox, which has its own. */
  readonly baseEnvironment: readonly string[] | undefined;
  readonly locate: LocateProgram;
  /** Whether engines from the operator's file may run here. */
  readonly runsConfiguredEngines: boolean;
  /** Whether a project's tests, which run code an agent wrote, may run here. */
  readonly runsTests: boolean;
  openRun(
    engine: Pick<StartableEngine, 'allowHosts'> & { readonly name: string },
    toolsUrl: string,
  ): Promise<EngineRun>;
}

/** The runner's own machine, with everything the runner can reach. */
export function machinePlace(options: {
  readonly host: Environment;
  /** The operator's choice to run what an agent wrote with nothing to contain it. */
  readonly unsafe: boolean;
}): ProgramPlace {
  return {
    start: startProgram,
    baseEnvironment: undefined,
    locate: (program) => findProgram(program, options.host['PATH']),
    runsConfiguredEngines: options.unsafe,
    runsTests: options.unsafe,
    openRun: (_engine, toolsUrl) =>
      Promise.resolve({ env: {}, toolsUrl, close: () => Promise.resolve() }),
  };
}

export function sandboxPlace(sandbox: Sandbox, log: EngineLog): ProgramPlace {
  const unstoppable = new AbortController().signal;
  return {
    start: sandbox.start,
    baseEnvironment: [],
    locate: async (program) => (await sandbox.find([program], unstoppable))[0],
    runsConfiguredEngines: true,
    runsTests: true,
    openRun: async (engine, toolsUrl) => {
      const { runnerAddress } = await sandbox.greet(unstoppable);
      return openGateway({
        address: runnerAddress,
        toolsUrl,
        allowHosts: engine.allowHosts,
        log: {
          info: (details, message) => {
            log.warn({ engine: engine.name, ...details }, message);
          },
        },
      });
    },
  };
}

/** The variables a program gets there: the base ones, if any, and those named. */
export function environmentIn(
  place: Pick<ProgramPlace, 'baseEnvironment'>,
  host: Environment,
  names: readonly string[] = [],
): Record<string, string> {
  return allowlistedEnvironment(host, names, place.baseEnvironment);
}
