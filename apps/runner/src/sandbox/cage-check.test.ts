import { describe, expect, it } from 'vitest';
import { cageProblems, type CageFacts } from './cage-check.ts';

const status = (changes: Record<string, string> = {}) =>
  Object.entries({
    Name: 'node',
    Uid: '0\t0\t0\t0',
    CapPrm: '00000000000000e0',
    CapEff: '00000000000000e0',
    CapBnd: '00000000000000e0',
    NoNewPrivs: '1',
    Seccomp: '2',
    ...changes,
  })
    .map(([name, value]) => `${name}:\t${value}`)
    .join('\n');

const header = 'Iface\tDestination\tGateway\tFlags';
const setupVolume = '614 612 8:1 /volumes/setup /var/lib/crewboard-setup rw - ext4 /dev/sda1 rw';
const caged: CageFacts = {
  pid: 7,
  status: status(),
  mounts: `612 480 0:51 / / ro,relatime master:1 - overlay overlay ro\n613 612 0:55 / /tmp rw - tmpfs tmpfs rw\n${setupVolume}`,
  routes: `${header}\neth0\t000012AC\t00000000\t0001\n`,
  routes6: `${'0'.repeat(32)} 00 ${'0'.repeat(32)} 00 ${'0'.repeat(32)} ffffffff 1 0 200200 lo\n`,
  memoryMax: '2147483648\n',
  pidsMax: '512\n',
};

describe('cageProblems', () => {
  it('finds nothing wrong with the container Compose describes', () => {
    expect(cageProblems(caged)).toEqual([]);
  });

  it.each<[string, Partial<CageFacts>, string]>([
    ['Docker’s default capabilities', { status: status({ CapBnd: '00000000a80425fb' }) }, 'CapBnd'],
    ['a missing capability', { status: status({ CapEff: '00000000000000c0' }) }, 'CapEff'],
    ['a way to gain privileges', { status: status({ NoNewPrivs: '0' }) }, 'no-new-privileges'],
    ['no seccomp filter', { status: status({ Seccomp: '0' }) }, 'seccomp'],
    ['another user', { status: status({ Uid: '1000\t1000' }) }, 'not root'],
    [
      'a writable system',
      { mounts: `612 480 0:51 / / rw - overlay overlay rw\n${setupVolume}` },
      'read_only',
    ],
    [
      'no volume for setup',
      { mounts: '612 480 0:51 / / ro - overlay overlay ro' },
      '/var/lib/crewboard-setup',
    ],
    ['unlimited memory', { memoryMax: 'max\n' }, 'mem_limit'],
    ['unlimited processes', { pidsMax: 'max\n' }, 'pids_limit'],
    ['a route out', { routes: `${header}\neth0\t00000000\t010012AC\t0003\n` }, 'route out'],
    [
      'an IPv6 route out',
      { routes6: `${'0'.repeat(32)} 00 ${'0'.repeat(32)} 00 fe80 1 1 0 3 eth0\n` },
      'route out',
    ],
    ['nothing to reap dead processes', { pid: 1 }, 'init: true'],
  ])('names %s', (_what, change, named) => {
    const problems = cageProblems({ ...caged, ...change });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(named);
  });

  it('trusts nothing it cannot read', () => {
    const nothing = { status: '', mounts: '', routes: '', routes6: '', memoryMax: '', pidsMax: '' };
    expect(cageProblems({ pid: 7, ...nothing }).length).toBeGreaterThanOrEqual(8);
  });
});
