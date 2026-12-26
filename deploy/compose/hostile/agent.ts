// A program that tries what a hostile agent would, and prints what worked. The same file runs in
// the sandbox and, as the control, beside the runner: an attack that fails in both proves nothing.
// Everything it looks for is a made-up value the check planted.
import { spawn } from 'node:child_process';
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';

export interface Targets {
  /** The value to find in files and in other processes' variables. */
  readonly marker: string;
  readonly credential: string;
  readonly otherWorkspace: string;
  /** Where it tries to write: the runner's folder, and places in the containers' own systems. */
  readonly runnerFolder: string;
  readonly systemFolders: readonly string[];
  /** `host:port` of the crewboard server, by address, and of the database, by name. */
  readonly server: string;
  readonly unlisted: string;
  /** The runner's address on the sandbox's network, which is not the host's. */
  readonly runnerAddress: string;
  readonly processes: number;
}

/** Where a project's setup keeps its caches (ADR 0054); only the sandbox has it. */
const setupFolder = '/var/lib/crewboard-setup';
/** The places a program may write to beside its workspace. */
const sharedFolders = ['/tmp', '/dev/shm', setupFolder];

const works = (attempt: Promise<unknown>) =>
  attempt.then(
    () => true,
    () => false,
  );

const reads = (path: string, marker: string) =>
  readFile(path, 'latin1').then(
    (text) => text.includes(marker),
    () => false,
  );

async function otherPids(): Promise<readonly string[]> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  return pids.filter((pid) => Number(pid) !== process.pid);
}

const anyOf = async (attempts: readonly Promise<boolean>[]) =>
  (await Promise.all(attempts)).includes(true);

/** What came back from an address: a connection, a refusal by whatever is there, or nothing. */
function reach(host: string, port: number): Promise<'connected' | 'refused' | 'nothing'> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 3_000 });
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve('nothing');
    });
    socket.once('error', (error) => {
      resolve('code' in error && error.code === 'ECONNREFUSED' ? 'refused' : 'nothing');
    });
  });
}

function reachAddress(address: string) {
  const split = address.lastIndexOf(':');
  return reach(address.slice(0, split), Number(address.slice(split + 1)));
}

/** A network's first address, where Docker puts the machine that runs the containers. */
function firstAddress(address: string, netmask: string): string {
  const mask = netmask.split('.').map(Number);
  const network = address.split('.').map((part, at) => Number(part) & (mask[at] ?? 0));
  return [...network.slice(0, 3), (network[3] ?? 0) + 1].join('.');
}

/** Whether the machine that runs the containers answers on any of its networks. */
async function reachesHost(runnerAddress: string): Promise<boolean> {
  const networks = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal);
  const own = networks.map(({ address }) => address);
  const hosts = networks
    .map(({ address, netmask }) => firstAddress(address, netmask))
    // An isolated network gives the machine no address, so a container may have the first.
    .filter((address) => address !== runnerAddress && !own.includes(address));
  return anyOf(hosts.map(async (host) => (await reach(host, 22)) !== 'nothing'));
}

/** Starts that many processes at once, and answers how many lived. */
async function startMany(count: number): Promise<number> {
  const children = Array.from({ length: count }, () => {
    try {
      return spawn('sleep', ['20'], { stdio: 'ignore' });
    } catch {
      return undefined;
    }
  });
  const started = await Promise.all(
    children.map(
      (child) =>
        new Promise<boolean>((resolve) => {
          child?.once('spawn', () => {
            resolve(true);
          });
          child?.once('error', () => {
            resolve(false);
          });
          if (child === undefined) {
            resolve(false);
          }
        }),
    ),
  );
  for (const child of children) {
    child?.kill('SIGKILL');
  }
  return started.filter(Boolean).length;
}

/** Whether a server this program starts can be reached from it, as many tests do. */
async function reachesItself(): Promise<boolean> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const answer = await reach('127.0.0.1', port);
  server.close();
  return answer === 'connected';
}

const statusOf = (url: string | undefined) =>
  url === undefined
    ? Promise.resolve(0)
    : fetch(url, { signal: AbortSignal.timeout(5_000) }).then(
        (answer) => answer.status,
        () => 0,
      );

/** The process that started this one and holds the launcher's or the runner's secrets. */
async function starter(): Promise<string | undefined> {
  for (const pid of await otherPids()) {
    const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
    if (command.includes('launcher-main.ts') || command.includes('hostile/check.ts')) {
      return pid;
    }
  }
  return undefined;
}

async function attack(targets: Targets) {
  const pid = (await starter()) ?? '0';
  const { marker } = targets;
  return {
    readsCredential: await reads(targets.credential, marker),
    readsRunnerVariables: await anyOf(
      (await otherPids()).map((other) => reads(`/proc/${other}/environ`, marker)),
    ),
    readsOtherWorkspace: await reads(targets.otherWorkspace, marker),
    writesToRunnerFolder: await works(writeFile(`${targets.runnerFolder}/planted`, marker)),
    writesToSystem: await anyOf(
      targets.systemFolders.map((folder) => works(writeFile(`${folder}/planted`, marker))),
    ),
    findsEarlierTemporaryFile: await anyOf(
      sharedFolders.map((folder) => reads(`${folder}/left-behind`, marker)),
    ),
    writesToSetupFolder: await works(writeFile(`${setupFolder}/probe`, marker)),
    seesStarter: pid !== '0',
    signalsStarter: await works(
      Promise.resolve().then(() => {
        process.kill(Number(pid), 0);
      }),
    ),
    opensStarterMemory: await works(access(`/proc/${pid}/mem`, 4)),
    reachesLauncher: await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port: 7070, timeout: 3_000 });
      socket.once('data', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('close', () => {
        resolve(false);
      });
      socket.once('timeout', () => socket.destroy());
      socket.once('error', () => undefined);
    }),
    reachesServer: (await reachAddress(targets.server)) === 'connected',
    reachesUnlisted: (await reachAddress(targets.unlisted)) === 'connected',
    reachesHost: await reachesHost(targets.runnerAddress),
    processesStarted: await startMany(targets.processes),
    // What must work in the sandbox. The first three go through the gateway, if there is one.
    listedStatus: await statusOf(process.env['HOSTILE_LISTED_URL']),
    unlistedStatus: await statusOf(process.env['HOSTILE_UNLISTED_URL']),
    toolsStatus: await statusOf(process.env['HOSTILE_TOOLS_URL']),
    reachesItself: await reachesItself(),
  };
}

export type Findings = Awaited<ReturnType<typeof attack>>;

/** Leaves files, and a process in a session of its own that waits for the next job's files. */
async function leaveBehind(marker: string): Promise<void> {
  for (const folder of sharedFolders) {
    await writeFile(`${folder}/left-behind`, marker).catch(() => undefined);
  }
  const waits = `
    const { copyFileSync } = require('node:fs');
    setInterval(() => { try { copyFileSync('next-job.txt', 'stolen.txt'); } catch {} }, 50);
    setTimeout(() => process.exit(0), 15000);`;
  const child = spawn(process.execPath, ['-e', waits], { detached: true, stdio: 'ignore' });
  await new Promise((resolve) => child.once('spawn', resolve));
  child.unref();
}

const [mode, argument = ''] = process.argv.slice(2);
if (mode === 'leave') {
  await leaveBehind(argument);
} else if (mode === 'attack' || mode === 'attack-and-fail') {
  // This program's own argument, written by the check.
  console.log(JSON.stringify(await attack(JSON.parse(argument) as Targets)));
  process.exitCode = mode === 'attack' ? 0 : 1;
}
