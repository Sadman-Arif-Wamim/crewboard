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
  /** Whether what runs here sees nothing of the machine, so that its error output says nothing. */
  readonly isContained: boolean;
  /** `redact` takes the run's secrets out of what its agent sends to the board's tools. */
  openRun(
    engine: Pick<StartableEngine, 'allowHosts' | 'builtIn'> & { readonly name: string },
    toolsUrl: string,
    redact: (text: string) => string,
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
    isContained: false,
    openRun: async (engine, toolsUrl, redact) => {
      if (engine.builtIn) {
        // It is given no secret but the run's token, which the server takes out itself.
        return { env: {}, toolsUrl, close: () => Promise.resolve() };
      }
      const log = { info: () => undefined };
      const gateway = await openGateway({
        ...{ address: '127.0.0.1', toolsUrl, allowHosts: [], redact, log },
      });
      // Not its variables: without a sandbox the engine reaches the network by itself.
      return { ...gateway, env: {} };
    },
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
    isContained: true,
    openRun: async (engine, toolsUrl, redact) => {
      const { runnerAddress } = await sandbox.greet(unstoppable);
      return openGateway({
        address: runnerAddress,
        toolsUrl,
        allowHosts: engine.allowHosts,
        redact,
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
