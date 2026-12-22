// The sandbox container's entry point (ADR 0045). It checks its own container first, and serves no
// one if anything is missing. It kills every other process it can see, so it must never run outside
// that container: the check is what makes sure of it.
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { findProgram } from '../find-program.ts';
import { createLogger } from '../logger.ts';
import { runToEnd, startProgram } from '../programs.ts';
import { cageProblems, readCage } from './cage-check.ts';
import { createLauncher } from './launcher.ts';
import { launcherPort } from './protocol.ts';

/** The image's `node` user, which owns the workspace here as it does in the runner's container. */
const user = { uid: 1000, gid: 1000 };
const workspace = '/var/lib/crewboard-sandbox/job';
/** Every place but the workspace that a program can write to. */
const temporaryFolders = ['/tmp', '/dev/shm', '/dev/mqueue'];
const cleaningTimeoutMs = 60_000;
/** How long killed processes get to disappear. */
const deathTimeoutMs = 10_000;

const env = {
  PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
  HOME: '/tmp',
  TMPDIR: '/tmp',
  LANG: 'C.UTF-8',
};
const logger = createLogger({ level: 'info' });

function killAll(): void {
  try {
    // Every process but this one and the container's first, in one call that no fork can outrun.
    process.kill(-1, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
      throw error;
    }
  }
}

/** How many processes of the programs' user are alive; a dead one waiting to be reaped is not. */
async function alive(): Promise<number> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const statuses = await Promise.all(
    pids.map((pid) => readFile(`/proc/${pid}/status`, 'utf8').catch(() => '')),
  );
  return statuses.filter(
    (status) =>
      new RegExp(`^Uid:\\s*${String(user.uid)}\\b`, 'm').test(status) &&
      !/^State:\s*[ZX]/m.test(status),
  ).length;
}

async function endEveryProgram(): Promise<void> {
  const deadline = Date.now() + deathTimeoutMs;
  do {
    killAll();
    if ((await alive()) === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  throw new Error('A killed process is still there.');
}

/** Runs one of the image's own tools as the programs' user, who owns what it cleans. */
async function tool(...command: [string, ...string[]]): Promise<number | null> {
  const run = await runToEnd({
    command,
    cwd: '/',
    env,
    user,
    timeoutMs: cleaningTimeoutMs,
    maxOutputBytes: 4096,
    maxOutputChars: 500,
    signal: new AbortController().signal,
  });
  return run.kind === 'exited' ? run.exitCode : null;
}

async function empty(folders: readonly string[]): Promise<void> {
  // A folder its owner closed must be opened before anything below it can be removed.
  await tool(
    ...(['find', ...folders, '-mindepth', '1', '-type', 'd', '!', '-perm', '-700'] as const),
    ...['-exec', 'chmod', 'u+rwx', '{}', ';'],
  );
  if ((await tool('find', ...folders, '-mindepth', '1', '-delete')) !== 0) {
    throw new Error(`Could not empty ${folders.join(', ')}.`);
  }
}

/** The program may have closed the workspace itself: the launcher must be able to enter it. */
async function openWorkspace(): Promise<void> {
  if ((await tool('chmod', '0755', workspace)) !== 0) {
    throw new Error('Could not open the workspace.');
  }
}

const problems = cageProblems(await readCage());
if (problems.length > 0) {
  logger.fatal({ problems }, 'this container is not a sandbox, so nothing will be started in it');
  process.exit(1);
}

const launcher = createLauncher({
  instance: randomUUID(),
  newNonce: () => randomBytes(32).toString('hex'),
  start: (order, onExit) =>
    startProgram({
      command: order.command,
      cwd: workspace,
      env: { ...env, ...order.env },
      user,
      onExit,
    }),
  find: (program) => findProgram(program, env.PATH),
  killAll,
  settle: async () => {
    await endEveryProgram();
    await empty(temporaryFolders);
    // System V shared memory outlives its processes. It holds only what a program chose to leave.
    if ((await tool('ipcrm', '--all')) !== 0) {
      logger.warn({}, 'could not remove shared memory');
    }
    await openWorkspace();
  },
  emptyWorkspace: async () => {
    await openWorkspace();
    await empty([workspace]);
  },
  giveUp: (error) => {
    logger.fatal({ err: error }, 'the sandbox could not be emptied; restarting it');
    process.exit(1);
  },
  log: logger,
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    process.exit(0);
  });
}
launcher.listen(launcherPort, () => {
  logger.info({ port: launcherPort }, 'the sandbox is ready');
});
