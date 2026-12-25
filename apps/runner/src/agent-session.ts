// Runs a job's agent (P1-25): starts the agent's command in the workspace, speaks ACP to it over
// its standard streams, opens a session in the workspace with the board's tools, and sends the
// ticket as the prompt. What the agent asks for on the way is answered from its role's contract
// (agent-requests.ts). Every step has a timeout, and so has the agent's silence: an agent that is
// stuck is stopped, and the run fails with a reason that says how (ADR 0044).
import { Readable, Writable } from 'node:stream';
import {
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AnyMessage,
  type StopReason,
} from '@agentclientprotocol/sdk';
import {
  maxRunFailureMessageLength,
  type PermissionTotals,
  type RunUsage,
} from '@crewboard/domain';
import type { RolePermissions } from '@crewboard/role-contracts';
import { currentTraceCarrier } from '@crewboard/telemetry';
import { agentRequests } from './agent-requests.ts';
import {
  cleanOutput,
  OutputTail,
  startProgram,
  stopGraceMs,
  type ProgramExit,
  type StartProgram,
} from './programs.ts';
import type { StartableEngine } from './engines.ts';
import type { ProgressRecorder } from './progress.ts';
import { createRedactor, redactUpdates } from './redact.ts';
import {
  createTurnMeter,
  limitWords,
  reportedTokens,
  type LimitReason,
  type TurnLimits,
} from './run-limits.ts';
import type { ChangedFiles } from './run-work.ts';
import { SandboxUnavailable } from './sandbox/client.ts';
import { openWorkspaceFiles } from './workspace-files.ts';

/** The largest message either side may send; a file the agent writes must fit in one. */
export const maxAgentMessageBytes = 8 * 1024 * 1024;

/**
 * How long to wait for an agent's exit once its connection has closed. Its streams close a moment
 * before its exit is known, and the exit says more.
 */
const exitWaitMs = 2_000;

/** The board's tools, as the agent reaches them: an MCP server over HTTP. */
export interface AgentTools {
  readonly url: string;
  /**
   * The run's capability token, a secret. The agent gets it in session/new and nowhere else: an
   * environment variable or an argument would show in the host's process list.
   */
  readonly token: string;
}

export interface AgentLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
}

export interface AgentRunOptions {
  /** The agent to start: its command, its environment, and what of them must not be reported. */
  readonly engine: StartableEngine;
  readonly workspace: string;
  /** Starts the agent: in the sandbox, or on this machine, which is the default (ADR 0045). */
  readonly start?: StartProgram;
  /**
   * Whether a failed run's message may quote a configured engine's error output, redacted. Only in
   * the sandbox, where it cannot describe the operator's machine (ADR 0046). False unless given.
   */
  readonly quotesErrorOutput?: boolean;
  readonly prompt: string;
  /** What the role's contract lets the agent do when it asks. */
  readonly permissions: RolePermissions;
  /**
   * The job's stage role and attempt, which session/new tells the agent (ADR 0040), and for a QA
   * stage which files the work it checks changed (ADR 0048).
   */
  readonly job: {
    readonly stage: 'build' | 'qa' | 'plan';
    readonly attempt: number;
    readonly changedFiles?: ChangedFiles;
  };
  readonly tools: AgentTools;
  /** How long initialize and session/new may each take. */
  readonly startTimeoutMs: number;
  /** What the agent may use in its prompt turn; it is stopped as soon as it goes past any of it. */
  readonly limits: TurnLimits;
  /**
   * How long the agent may send nothing at all during its turn. Any ACP message counts; a call of
   * the board's tools does not, since it goes to the server and not through the runner.
   */
  readonly silenceTimeoutMs: number;
  /** How long a cancelled agent gets to end its turn before it is stopped. */
  readonly cancelGraceMs?: number;
  readonly progress: Pick<ProgressRecorder, 'record' | 'decided'>;
  readonly log: AgentLog;
  /** Aborts when the lease is lost or the runner is stopping. */
  readonly signal: AbortSignal;
}

/** `engine_unavailable`: the agent never answered `initialize`, so it did none of the work. */
export type AgentFailure =
  | 'agent_failed'
  | 'agent_stopped'
  | 'agent_crashed'
  | 'agent_silent'
  | 'agent_message_too_large'
  | 'agent_timed_out'
  | LimitReason
  | 'engine_unavailable';

/** What the runner counted of a run, however it ended. */
export interface AgentCounts {
  readonly permissions: PermissionTotals;
  /** Left out when the agent's turn never began. */
  readonly usage?: RunUsage;
}

export type AgentRun =
  | ({ readonly kind: 'finished' } & AgentCounts)
  | ({
      readonly kind: 'failed';
      readonly reason: AgentFailure;
      readonly message: string;
    } & AgentCounts)
  | { readonly kind: 'stopped' };

/** Why the runner ended the run before the agent did. */
type Ending =
  | {
      readonly kind: 'cut-short';
      readonly reason: 'agent_timed_out' | 'agent_silent' | LimitReason;
      readonly message: string;
    }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'exited' };

/** The agent's program ended before its turn did. */
class AgentExited extends Error {
  constructor(exit: ProgramExit) {
    super(
      `The agent exited before its turn ended, with ${exit.signal ?? `code ${String(exit.exitCode)}`}.`,
    );
  }
}

/**
 * Runs the agent to the end of its turn, or stops it. Never throws for what the agent does; it does
 * throw when the sandbox cannot say that the agent is dead, since nothing may then be done with the
 * workspace.
 */
export async function runAgent(options: AgentRunOptions): Promise<AgentRun> {
  const redactor = createRedactor(options.tools.token, options.engine.secrets);
  const updates = redactUpdates(redactor, options.progress.record);
  const files = await openWorkspaceFiles(options.workspace);
  let ending: Ending | undefined;
  const requests = agentRequests({
    files,
    permissions: options.permissions,
    redact: redactor.redact,
    update: (update) => {
      updates.record(update);
    },
    decided: (entry) => {
      options.progress.decided(entry);
    },
    log: options.log,
    onSteps: (total) => {
      meter.steps(total);
    },
    isEnding: () => ending !== undefined,
  });
  const meter = createTurnMeter(options.limits, (reason) => {
    cutShort(reason, limitWords(reason, options.limits));
  });
  const counts = (): AgentCounts => {
    const usage = meter.usage();
    return { permissions: requests.totals(), ...(usage === undefined ? {} : { usage }) };
  };
  const failed = (reason: AgentFailure, message: string): AgentRun => ({
    kind: 'failed',
    reason,
    message:
      redactor
        .redact(cleanOutput(message))
        .replace(/\n/g, ' ')
        .slice(0, maxRunFailureMessageLength) || reason,
    ...counts(),
  });
  const program = (options.start ?? startProgram)({
    command: options.engine.command,
    cwd: files.root,
    env: options.engine.env,
  });
  const stderr = new OutputTail(4096);
  program.stderr.on('data', (chunk: Buffer) => {
    stderr.push(chunk);
  });

  const { name, builtIn } = options.engine;
  const saidNow = () => stderr.text(500, redactor.redact).trim();
  /** The engine did not start. The server learns only its name; the runner's log says why. */
  const unavailable = (detail: string): AgentRun => {
    options.log.warn(
      { engine: name, detail: redactor.redact(detail), said: saidNow() },
      'the engine could not start',
    );
    return failed(
      'engine_unavailable',
      `The engine ${name} could not start; the runner’s log says why.`,
    );
  };
  const start = { answered: false };
  let timer: NodeJS.Timeout | undefined;
  let silence: NodeJS.Timeout | undefined;
  let notifyCancel: (() => Promise<void>) | undefined;
  const end = (next: Ending) => {
    ending ??= next;
    meter.end();
  };

  /** Asks the agent to cancel its turn, and stops it if it has not after a while. */
  const cancel = () => {
    void notifyCancel?.().catch(() => undefined);
    setTimeout(() => void program.stop(), options.cancelGraceMs ?? stopGraceMs).unref();
  };
  /**
   * Ends the run for a reason of the runner's own. The agent is asked to cancel first: its answer to
   * that may still say what it used.
   */
  const cutShort = (reason: Extract<Ending, { kind: 'cut-short' }>['reason'], message: string) => {
    if (ending === undefined) {
      end({ kind: 'cut-short', reason, message });
      cancel();
    }
  };
  /** Starts the timer for a step of the agent's start, in place of the last one's. */
  const startDeadline = (step: string) => {
    clearTimeout(timer);
    const ms = options.startTimeoutMs;
    timer = setTimeout(() => {
      cutShort('agent_timed_out', `The agent did not finish ${step} within ${String(ms)} ms.`);
    }, ms);
  };
  /** Starts the agent's turn, which its limits hold for. */
  const beginTurn = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      cutShort('time_limit_reached', limitWords('time_limit_reached', options.limits));
    }, options.limits.timeMs);
    meter.begin();
  };
  /** Starts the wait for the agent's next message, or restarts it when one arrives. */
  const awaitMessage = () => {
    clearTimeout(silence);
    silence = setTimeout(() => {
      cutShort(
        'agent_silent',
        `The agent sent nothing for ${String(options.silenceTimeoutMs)} ms.`,
      );
    }, options.silenceTimeoutMs);
  };
  const onAbort = () => {
    end({ kind: 'stopped' });
    cancel();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  if (options.signal.aborted) {
    onAbort();
  }

  // Counted before it is read as messages, so that nothing the agent sends is left out.
  const measured = new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      meter.output(chunk.byteLength);
      controller.enqueue(chunk);
    },
  });
  const stream = ndJsonStream(
    Writable.toWeb(program.stdin),
    // A pipe without an encoding yields bytes; Node types its web stream as any chunk.
    (Readable.toWeb(program.stdout) as ReadableStream<Uint8Array>).pipeThrough(measured),
    { maxMessageBytes: maxAgentMessageBytes },
  );
  const heard = new TransformStream<AnyMessage, AnyMessage>({
    transform: (message, controller) => {
      // Only during the turn: until then each step has its own timer.
      if (silence !== undefined && ending === undefined) {
        awaitMessage();
      }
      controller.enqueue(message);
    },
  });
  const turn = requests.app.connectWith(
    { writable: stream.writable, readable: stream.readable.pipeThrough(heard) },
    async (context): Promise<StopReason> => {
      startDeadline('initialize');
      const initialized = await context.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: options.permissions.changeFiles },
          // Off: crewboard runs the stage's tests itself.
          terminal: false,
        },
      });
      if (initialized.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `The agent speaks ACP version ${String(initialized.protocolVersion)}; the runner speaks ${String(PROTOCOL_VERSION)}.`,
        );
      }
      start.answered = true;
      startDeadline('session/new');
      const offersTools = initialized.agentCapabilities?.mcpCapabilities?.http === true;
      if (!offersTools) {
        options.log.warn({}, 'the agent cannot use MCP servers over HTTP; it runs without tools');
      }
      const session = await context
        .buildSession({
          cwd: files.root,
          mcpServers: offersTools
            ? [
                {
                  type: 'http',
                  name: 'crewboard',
                  url: options.tools.url,
                  headers: [{ name: 'Authorization', value: `Bearer ${options.tools.token}` }],
                },
              ]
            : [],
          // ACP reserves the W3C names in _meta, so the agent's tool calls can join this trace.
          // Namespaced, so they cannot clash with another extension's keys (ADR 0040).
          _meta: {
            ...currentTraceCarrier(),
            'crewboard/stage': options.job.stage,
            'crewboard/attempt': options.job.attempt,
            // So that an agent that knows them can stop by itself, and say more (ADR 0049).
            'crewboard/limits': {
              time_ms: options.limits.timeMs,
              steps: options.limits.steps,
              output_bytes: options.limits.outputBytes,
            },
            ...(options.job.changedFiles === undefined
              ? {}
              : { 'crewboard/changed_files': options.job.changedFiles }),
          },
        })
        .start();
      notifyCancel = () => context.notify('session/cancel', { sessionId: session.sessionId });
      if (ending !== undefined) {
        await notifyCancel();
      }
      beginTurn();
      awaitMessage();
      const answer = await session.prompt(options.prompt);
      meter.end();
      meter.tokens(reportedTokens(answer._meta));
      return answer.stopReason;
    },
  );
  // Settled below by the race; these keep a late rejection of the loser from going unhandled.
  turn.catch(() => undefined);
  const exited = program.exited.then((exit) => {
    end({ kind: 'exited' });
    return exit;
  });
  exited.catch(() => undefined);

  /** The exit that closed the connection, if there was one; an answer from the agent stands. */
  const exitBehind = async (error: unknown): Promise<unknown> =>
    error instanceof RequestError || error instanceof AgentExited
      ? error
      : Promise.race([
          exited.then(
            (exit) => new AgentExited(exit),
            (why: unknown) => (why instanceof SandboxUnavailable ? why : error),
          ),
          new Promise((resolve) => setTimeout(resolve, exitWaitMs, error).unref()),
        ]);

  try {
    const stopReason = await Promise.race([
      turn,
      exited.then((exit) => {
        throw new AgentExited(exit);
      }),
    ]);
    const why: Ending | undefined = ending;
    if (why?.kind === 'cut-short') {
      return failed(why.reason, why.message);
    }
    if (why?.kind === 'stopped') {
      return { kind: 'stopped' };
    }
    switch (stopReason) {
      case 'end_turn':
        return { kind: 'finished', ...counts() };
      case 'refusal':
        return failed('agent_stopped', 'The agent refused to do the job.');
      case 'max_tokens':
      case 'max_turn_requests':
        return failed('agent_stopped', `The agent stopped before finishing: ${stopReason}.`);
      case 'cancelled':
        return failed('agent_stopped', 'The agent cancelled its turn.');
    }
  } catch (thrown) {
    // Read before the wait below, which may see the exit that a timeout or a stop caused.
    const why: Ending | undefined = ending;
    if (why?.kind === 'stopped') {
      return { kind: 'stopped' };
    }
    if (thrown instanceof Error && thrown.name === 'MessageTooLargeError') {
      return failed(
        'agent_message_too_large',
        `The agent sent a message larger than ${String(maxAgentMessageBytes)} bytes.`,
      );
    }
    if (thrown instanceof SandboxUnavailable) {
      throw thrown;
    }
    const error = await exitBehind(thrown);
    if (error instanceof SandboxUnavailable) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : 'The agent failed.';
    if (!start.answered) {
      return unavailable(why?.kind === 'cut-short' ? why.message : detail);
    }
    if (why?.kind === 'cut-short') {
      return failed(why.reason, why.message);
    }
    const reason = error instanceof AgentExited ? 'agent_crashed' : 'agent_failed';
    const said = saidNow();
    if (!builtIn && said !== '') {
      options.log.warn({ engine: name, said }, 'the agent failed');
      if (options.quotesErrorOutput !== true) {
        // What another vendor's agent prints may describe the machine, so it stays on it.
        return failed(reason, detail);
      }
    }
    return failed(reason, said === '' ? detail : `${detail} It said: ${said}`);
  } finally {
    clearTimeout(timer);
    clearTimeout(silence);
    options.signal.removeEventListener('abort', onAbort);
    // Closing its input tells the agent to exit; it is stopped if it does not.
    program.stdin.end();
    await Promise.race([
      exited.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, stopGraceMs)),
    ]);
    await program.stop();
    updates.end();
  }
}
