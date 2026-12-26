// The runner's side of the sandbox (ADR 0045): starts programs through its launcher, with the same
// shape as programs.ts gives for this machine. A program counts as ended only once the launcher says
// nothing of it is left. If the connection breaks first, that is known only when the launcher takes
// orders again, since it kills everything when the runner goes.
import { connect, type Socket } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import {
  ProgramNotStarted,
  stopGraceMs,
  type ProgramExit,
  type RunningProgram,
  type StartProgram,
} from '../programs.ts';
import {
  answerSchema,
  createFrameReader,
  encodeFrame,
  encodeJson,
  encodeStream,
  helloSchema,
  helloVersionSchema,
  parseJson,
  ProtocolError,
  protocolVersion,
  type Answer,
  type Frame,
  type Hello,
  type Order,
} from './protocol.ts';

/** The launcher cannot be reached, or broke off: a fault of the runner's machine, not of the job. */
export class SandboxUnavailable extends Error {
  override readonly name: string = 'SandboxUnavailable';
}

/** The sandbox runs an older version than this runner needs. Only its operator can change that. */
export class SandboxOutdated extends SandboxUnavailable {
  override readonly name = 'SandboxOutdated';
}

function checkVersion(frame: Frame): void {
  const { version } = parseJson(helloVersionSchema, frame);
  if (version < protocolVersion) {
    throw new SandboxOutdated(
      'The sandbox image is older than this runner. Rebuild it, and update its service in the Compose file.',
    );
  }
  if (version > protocolVersion) {
    throw new SandboxUnavailable('The sandbox image is newer than this runner. Update the runner.');
  }
}

/** Where the launcher is, and the runner's own address on the network they share. */
export interface SandboxGreeting {
  readonly instance: string;
  readonly runnerAddress: string;
}

export interface Sandbox {
  /** Whether the launcher takes orders now; throws `SandboxUnavailable` if it does not. */
  greet(signal: AbortSignal): Promise<SandboxGreeting>;
  readonly start: StartProgram;
  /** Where each program is inside the sandbox; undefined for one it does not have. */
  find(programs: readonly string[], signal: AbortSignal): Promise<readonly (string | undefined)[]>;
  /** Empties the shared workspace, from inside, where its owner's rights are the agent's own. */
  emptyWorkspace(signal: AbortSignal): Promise<void>;
}

export interface SandboxOptions {
  readonly host: string;
  readonly port: number;
  /** How long the launcher may take to say hello. */
  readonly helloTimeoutMs?: number;
  /** How long it may take to come back after the connection breaks. */
  readonly recoveryTimeoutMs?: number;
}

type OrderWithoutNonce = Order extends infer One
  ? One extends Order
    ? Omit<One, 'nonce'>
    : never
  : never;

/** A connection the launcher has greeted. */
interface Session {
  readonly socket: Socket;
  readonly hello: Hello;
  /** Hands over the frames that arrive after the hello, and the connection's end. */
  onFrames(take: (frame: Frame) => void, ended: (error?: Error) => void): void;
}

/** How long killing everything and emptying the temporary folders may take, beyond the program. */
const orderTimeoutMs = 3 * 60_000;

export function createSandbox(options: SandboxOptions): Sandbox {
  const { host, port, helloTimeoutMs = 5_000, recoveryTimeoutMs = 60_000 } = options;

  function open(signal: AbortSignal): Promise<Session> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host, port });
      const read = createFrameReader();
      const early: Frame[] = [];
      let greeted = false;
      let failure: Error | undefined;
      let take: ((frame: Frame) => void) | undefined;
      let ended: ((error?: Error) => void) | undefined;
      const fail = (error: Error) => {
        failure ??= error;
        socket.destroy();
      };
      const timer = setTimeout(() => {
        fail(new SandboxUnavailable('The sandbox did not answer in time.'));
      }, helloTimeoutMs);
      const onAbort = () => {
        fail(new SandboxUnavailable('Stopped waiting for the sandbox.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
      const onFrame = (frame: Frame) => {
        if (greeted) {
          if (take === undefined) {
            early.push(frame);
          } else {
            take(frame);
          }
          return;
        }
        if (frame.type !== 'hello') {
          throw new ProtocolError('The sandbox did not say hello first.');
        }
        checkVersion(frame);
        const hello = parseJson(helloSchema, frame);
        greeted = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve({
          socket,
          hello,
          onFrames: (takeFrame, onEnded) => {
            take = takeFrame;
            ended = onEnded;
            for (const waiting of early.splice(0)) {
              takeFrame(waiting);
            }
            if (socket.destroyed) {
              onEnded(failure);
            }
          },
        });
      };
      socket.on('data', (chunk: Buffer) => {
        try {
          for (const frame of read(chunk)) {
            onFrame(frame);
          }
        } catch (error) {
          fail(error instanceof Error ? error : new ProtocolError('The sandbox broke off.'));
        }
      });
      socket.on('error', (error) => {
        failure ??= new SandboxUnavailable(`The sandbox cannot be reached: ${error.message}`);
      });
      socket.on('close', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (greeted) {
          ended?.(failure);
        } else {
          // A launcher that is busy closes the connection without a word.
          reject(failure ?? new SandboxUnavailable('The sandbox is busy or stopping.'));
        }
      });
    });
  }

  const send = (session: Session, order: OrderWithoutNonce) =>
    session.socket.write(encodeJson('order', { ...order, nonce: session.hello.nonce }));

  /** Gives an order that starts no program, and waits for its answer. */
  async function ask(order: OrderWithoutNonce, signal: AbortSignal): Promise<Answer> {
    const session = await open(signal);
    const bound = AbortSignal.any([signal, AbortSignal.timeout(orderTimeoutMs)]);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        session.socket.destroy();
      };
      bound.addEventListener('abort', onAbort, { once: true });
      let answer: Answer | undefined;
      session.onFrames(
        (frame) => {
          answer = parseJson(answerSchema, frame);
          session.socket.end();
        },
        (error) => {
          bound.removeEventListener('abort', onAbort);
          if (answer === undefined) {
            reject(error ?? new SandboxUnavailable('The sandbox did not answer an order.'));
          } else {
            resolve(answer);
          }
        },
      );
      send(session, order);
      if (bound.aborted) {
        onAbort();
      }
    });
  }

  async function greet(signal: AbortSignal): Promise<SandboxGreeting> {
    const { socket, hello } = await open(signal);
    const runnerAddress = socket.localAddress ?? '';
    socket.destroy();
    return { instance: hello.instance, runnerAddress };
  }

  /** Waits until the launcher takes orders again, which it does only once nothing is left alive. */
  async function recovered(): Promise<void> {
    const deadline = AbortSignal.timeout(recoveryTimeoutMs);
    for (;;) {
      try {
        await greet(deadline);
        return;
      } catch (error) {
        if (deadline.aborted) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  const start: StartProgram = ({ command, env, onExit }): RunningProgram => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const opening = open(new AbortController().signal);
    opening.catch(() => undefined);
    /** Set by stop: from then on output nobody reads is dropped, so the end can still arrive. */
    let stopping = false;

    const exited = opening.then(
      (session) =>
        new Promise<ProgramExit>((resolve, reject) => {
          const { socket } = session;
          let started = false;
          let answer: Answer | undefined;
          const flowing = () => {
            socket.resume();
          };
          const pass = (stream: PassThrough, bytes: Buffer) => {
            if (stopping && stream.writableNeedDrain) {
              return;
            }
            if (!stream.write(bytes) && !stopping) {
              socket.pause();
              stream.once('drain', flowing);
            }
          };
          session.onFrames(
            (frame) => {
              switch (frame.type) {
                case 'started':
                  started = true;
                  return;
                case 'stdout':
                  pass(stdout, frame.payload);
                  return;
                case 'stderr':
                  pass(stderr, frame.payload);
                  return;
                case 'answer':
                  answer = parseJson(answerSchema, frame);
                  socket.end();
                  return;
                case 'hello':
                case 'order':
                case 'stdin':
                case 'stdinEnd':
                case 'stop':
                  throw new ProtocolError(`Only the runner sends ${frame.type}.`);
              }
            },
            (error) => {
              if (answer?.kind === 'exited') {
                const signal = answer.signal as NodeJS.Signals | null;
                resolve({ exitCode: answer.exit_code, signal });
              } else if (answer?.kind === 'not-started') {
                reject(new ProgramNotStarted(answer.message));
              } else if (started) {
                // The program is lost with the sandbox. Say so only once it is surely dead.
                recovered().then(() => {
                  resolve({ exitCode: null, signal: null });
                }, reject);
              } else {
                reject(error ?? new SandboxUnavailable('The sandbox started nothing.'));
              }
            },
          );
          send(session, { kind: 'start', command: [...command], env: { ...env } });
        }),
    );
    exited
      .catch(() => undefined)
      .finally(() => {
        stdout.end();
        stderr.end();
        onExit?.();
      });

    const stdin = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        opening.then(({ socket }) => {
          let flushed = true;
          for (const frame of encodeStream('stdin', chunk)) {
            flushed = !socket.destroyed && socket.write(frame);
          }
          if (flushed || socket.destroyed) {
            done();
          } else {
            const next = () => {
              socket.off('drain', next);
              socket.off('close', next);
              done();
            };
            socket.on('drain', next);
            socket.on('close', next);
          }
        }, done);
      },
      final: (done) => {
        opening.then(({ socket }) => {
          if (!socket.destroyed) {
            socket.write(encodeFrame('stdinEnd'));
          }
          done();
        }, done);
      },
    });
    // A program that ends while the runner still writes to it must not crash the runner.
    stdin.on('error', () => undefined);

    /** The program's end once it was told to stop. Fails only if nobody can say it is dead. */
    const ended = exited.catch((error: unknown): ProgramExit => {
      if (error instanceof ProgramNotStarted) {
        return { exitCode: null, signal: null };
      }
      throw error;
    });
    // A caller that stops a program without waiting must not crash the runner.
    ended.catch(() => undefined);

    const stop = (graceMs = stopGraceMs): Promise<ProgramExit> => {
      if (!stopping) {
        stopping = true;
        opening.then(
          ({ socket }) => {
            if (!socket.destroyed) {
              socket.write(encodeJson('stop', { grace_ms: graceMs }));
              socket.resume();
            }
          },
          () => undefined,
        );
      }
      return ended;
    };
    return { stdin, stdout, stderr, exited, stop };
  };

  return {
    greet,
    start,
    find: async (programs, signal) => {
      const answer = await ask({ kind: 'find', programs: [...programs] }, signal);
      if (answer.kind !== 'found' || answer.paths.length !== programs.length) {
        throw new SandboxUnavailable('The sandbox did not say which programs it has.');
      }
      return answer.paths.map((path) => path ?? undefined);
    },
    emptyWorkspace: async (signal) => {
      if ((await ask({ kind: 'empty' }, signal)).kind !== 'emptied') {
        throw new SandboxUnavailable('The sandbox did not empty the workspace.');
      }
    },
  };
}
