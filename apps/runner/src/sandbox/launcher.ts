// The sandbox's launcher (ADR 0045): starts one program at a time for the runner, as another user,
// and answers only once nothing of it is left.
//
// The agent it guards runs in the same container, so what protects the launcher is: it is another
// user, so no program can signal, trace or read it; it takes no order while a program runs, so
// nothing alive can give it one; and an order must repeat a value it sent on that connection, so an
// order left behind by a dead process is not obeyed. Between programs nothing else is alive, and
// only the runner shares the network, so no shared secret is needed.
import { createServer, type Server, type Socket } from 'node:net';
import { ProgramNotStarted, type RunningProgram } from '../programs.ts';
import {
  createFrameReader,
  encodeJson,
  encodeStream,
  orderSchema,
  parseJson,
  ProtocolError,
  protocolVersion,
  stopSchema,
  type Answer,
  type Frame,
  type Order,
} from './protocol.ts';

/** How long a connection may wait before it gives its order. */
const orderTimeoutMs = 10_000;

/** The most input kept for a program that does not read it. Past that, the run is over. */
const maxUnreadInputBytes = 64 * 1024 * 1024;

export interface LauncherDeps {
  /** Differs each time the launcher starts. */
  readonly instance: string;
  readonly newNonce: () => string;
  start(order: Extract<Order, { kind: 'start' }>, onExit: () => void): RunningProgram;
  find(program: string): Promise<string | undefined>;
  /** Kills every process in the sandbox but the launcher. */
  killAll(): void;
  /**
   * Watches what the job puts on disk while a program runs, and calls `stop` with the reason once it
   * is too much. The returned function ends the watch.
   */
  watchDisk(stop: (why: string) => void): () => void;
  /** Resolves once nothing is left of the last program: no process, and no temporary file. */
  settle(): Promise<void>;
  emptyWorkspace(): Promise<void>;
  /** The sandbox can no longer be trusted to be empty: ends it, for Docker to start it afresh. */
  giveUp(error: unknown): void;
  readonly log: { warn(details: Record<string, unknown>, message: string): void };
}

export function createLauncher(deps: LauncherDeps): Server {
  /** From an order's arrival until nothing of it is left. Stays set if that ever fails. */
  let busy = false;
  const waiting = new Set<Socket>();

  /** Runs the program with its streams on the connection, until nothing is left of it. */
  async function run(
    socket: Socket,
    order: Extract<Order, { kind: 'start' }>,
    onProgram: (program: RunningProgram) => void,
  ): Promise<Answer> {
    const program = deps.start(order, () => {
      // Its children would hold its streams open, and could outlive it.
      deps.killAll();
    });
    onProgram(program);
    socket.write(encodeJson('started', {}));
    const resume = () => {
      program.stdout.resume();
      program.stderr.resume();
    };
    socket.on('drain', resume);
    socket.on('close', resume);
    for (const name of ['stdout', 'stderr'] as const) {
      program[name].on('data', (chunk: Buffer) => {
        for (const frame of encodeStream(name, chunk)) {
          if (!socket.destroyed && !socket.write(frame)) {
            program.stdout.pause();
            program.stderr.pause();
          }
        }
      });
    }
    const unwatch = deps.watchDisk((why) => {
      deps.log.warn({ reason: why }, 'stopped a program because of the disk');
      if (!socket.destroyed) {
        // Its output is all the runner and a person see of it, so the reason goes there.
        for (const frame of encodeStream('stderr', Buffer.from(`\n${why}\n`))) {
          socket.write(frame);
        }
      }
      deps.killAll();
    });
    let answer: Answer;
    try {
      const exit = await program.exited;
      answer = { kind: 'exited', exit_code: exit.exitCode, signal: exit.signal };
    } catch (error) {
      if (!(error instanceof ProgramNotStarted)) {
        throw error;
      }
      answer = { kind: 'not-started', message: error.message };
    } finally {
      unwatch();
    }
    await deps.settle();
    return answer;
  }

  async function obey(
    socket: Socket,
    order: Order,
    onProgram: (program: RunningProgram) => void,
  ): Promise<Answer> {
    switch (order.kind) {
      case 'start':
        return run(socket, order, onProgram);
      case 'find': {
        const paths = await Promise.all(order.programs.map((program) => deps.find(program)));
        return { kind: 'found', paths: paths.map((path) => path ?? null) };
      }
      case 'empty':
        await deps.emptyWorkspace();
        return { kind: 'emptied' };
    }
  }

  function serve(socket: Socket): void {
    socket.on('error', () => undefined);
    if (busy) {
      socket.destroy();
      return;
    }
    waiting.add(socket);
    const nonce = deps.newNonce();
    const read = createFrameReader();
    let ordered = false;
    /** Whether this connection's own order is still being obeyed. */
    let obeying = false;
    let program: RunningProgram | undefined;

    const onOrder = (frame: Frame) => {
      const order = parseJson(orderSchema, frame);
      if (ordered || busy || order.nonce !== nonce) {
        throw new ProtocolError('An order was refused.');
      }
      ordered = true;
      obeying = true;
      busy = true;
      socket.setTimeout(0);
      waiting.delete(socket);
      for (const other of waiting) {
        other.destroy();
      }
      obey(socket, order, (started) => {
        program = started;
      }).then(
        (answer) => {
          obeying = false;
          busy = false;
          socket.end(encodeJson('answer', answer));
        },
        (error: unknown) => {
          deps.giveUp(error);
        },
      );
    };

    const onFrame = (frame: Frame) => {
      switch (frame.type) {
        case 'order':
          onOrder(frame);
          return;
        case 'stdin':
          program?.stdin.write(frame.payload);
          if ((program?.stdin.writableLength ?? 0) > maxUnreadInputBytes) {
            throw new ProtocolError('A program left too much of its input unread.');
          }
          return;
        case 'stdinEnd':
          program?.stdin.end();
          return;
        case 'stop':
          void program?.stop(parseJson(stopSchema, frame).grace_ms);
          return;
        case 'hello':
        case 'started':
        case 'stdout':
        case 'stderr':
        case 'answer':
          throw new ProtocolError(`Only the launcher sends ${frame.type}.`);
      }
    };

    socket.setTimeout(orderTimeoutMs, () => {
      socket.destroy();
    });
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const frame of read(chunk)) {
          onFrame(frame);
        }
      } catch (error) {
        deps.log.warn({ err: error }, 'closed a connection that broke the protocol');
        socket.destroy();
      }
    });
    socket.on('close', () => {
      waiting.delete(socket);
      if (program !== undefined && obeying) {
        // The runner is gone, and with it whoever would stop this program.
        deps.killAll();
      }
    });
    socket.write(encodeJson('hello', { version: protocolVersion, instance: deps.instance, nonce }));
  }

  return createServer(serve);
}
