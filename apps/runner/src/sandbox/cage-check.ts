// What the launcher checks of its own container before it serves anyone (ADR 0045), so that a
// Compose file edited by hand cannot quietly weaken the sandbox: exactly the capabilities it needs,
// no way to gain more, Docker's seccomp filter, a read-only system, a volume for setup's files, limits
// on memory and processes, and no route out.
import { readFile } from 'node:fs/promises';
import { setupFolder } from './protocol.ts';

/** KILL, SETGID and SETUID, as the kernel's bit mask: to stop programs, and to run them as another user. */
const neededCapabilities = 0xe0n;

export interface CageFacts {
  readonly pid: number;
  /** `/proc/self/status`. */
  readonly status: string;
  /** `/proc/self/mountinfo`. */
  readonly mounts: string;
  /** `/proc/net/route` and `/proc/net/ipv6_route`; empty without IPv6. */
  readonly routes: string;
  readonly routes6: string;
  /** cgroup v2's `memory.max` and `pids.max`; empty when they are not there. */
  readonly memoryMax: string;
  readonly pidsMax: string;
}

function field(status: string, name: string): string {
  return new RegExp(`^${name}:\\s*(\\S+)`, 'm').exec(status)?.[1] ?? '';
}

const isLimit = (value: string) => /^\d+$/.test(value.trim());

function hasDefaultRoute(facts: CageFacts): boolean {
  const v4 = facts.routes
    .split('\n')
    .slice(1)
    .some((line) => line.trim().split(/\s+/)[1] === '00000000');
  const v6 = facts.routes6.split('\n').some((line) => {
    const columns = line.trim().split(/\s+/);
    // The kernel always lists an unreachable default route on lo.
    return columns[0] === '0'.repeat(32) && columns[1] === '00' && columns.at(-1) !== 'lo';
  });
  return v4 || v6;
}

/** What is wrong with the container, in words for the operator; empty when nothing is. */
export function cageProblems(facts: CageFacts): readonly string[] {
  const problems: string[] = [];
  const check = (holds: boolean, problem: string) => {
    if (!holds) {
      problems.push(problem);
    }
  };
  for (const set of ['CapBnd', 'CapPrm', 'CapEff']) {
    const value = field(facts.status, set);
    check(
      /^[0-9a-f]+$/.test(value) && BigInt(`0x${value}`) === neededCapabilities,
      `${set} is not exactly SETUID, SETGID and KILL (cap_drop: ALL, then cap_add)`,
    );
  }
  check(field(facts.status, 'NoNewPrivs') === '1', 'no-new-privileges is not set (security_opt)');
  check(field(facts.status, 'Seccomp') === '2', 'no seccomp filter applies (security_opt)');
  check(field(facts.status, 'Uid') === '0', 'the launcher is not root in its container (user)');
  const root = facts.mounts.split('\n').find((line) => line.split(' ')[4] === '/');
  check(
    root?.split(' ')[5]?.split(',').includes('ro') === true,
    'the system is writable (read_only)',
  );
  const setup = facts.mounts.split('\n').find((line) => line.split(' ')[4] === setupFolder);
  check(
    setup?.split(' ')[5]?.split(',').includes('rw') === true,
    `${setupFolder} is not a volume it can write to (volumes)`,
  );
  check(isLimit(facts.memoryMax), 'memory has no limit (mem_limit), or cgroup v2 is missing');
  check(isLimit(facts.pidsMax), 'processes have no limit (pids_limit), or cgroup v2 is missing');
  check(!hasDefaultRoute(facts), 'there is a route out (the network must be internal)');
  check(facts.pid !== 1, 'nothing reaps dead processes (init: true)');
  return problems;
}

export async function readCage(): Promise<CageFacts> {
  const read = (path: string) => readFile(path, 'utf8').catch(() => '');
  const [status, mounts, routes, routes6, memoryMax, pidsMax] = await Promise.all([
    read('/proc/self/status'),
    read('/proc/self/mountinfo'),
    read('/proc/net/route'),
    read('/proc/net/ipv6_route'),
    read('/sys/fs/cgroup/memory.max'),
    read('/sys/fs/cgroup/pids.max'),
  ]);
  return { pid: process.pid, status, mounts, routes, routes6, memoryMax, pidsMax };
}
