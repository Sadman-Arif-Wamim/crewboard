// Importing from an address with real git, against https hosts of the test's own on this machine.
// Nothing here reaches the internet: every name is looked up by the test, and `.example.com` names
// no host. Each host counts what it receives, which is nothing for whatever is refused.
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isPublicAddress, type ImportPhase } from '@crewboard/domain';
import { createGit, importUploadPath, repositoryPath } from '@crewboard/git';
import { loopbackCertificate } from '@crewboard/git/testing';
import { ImportId, OrgId, ProjectId } from '@crewboard/kernel';
import { systemIdGenerator } from '@crewboard/kernel/system';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  aDeltaBomb,
  aSourceRepository,
  aTreeBomb,
  treeBody,
  type SourceRepository,
} from '../test-support/bundles.ts';
import {
  aGitHost,
  offering,
  offeringBundle,
  offeringWithoutEnd,
  withStatus,
  type Answer,
  type GitHost,
} from '../test-support/git-host.ts';
import type { CloneNetwork } from './clone-address.ts';
import { cloneSettings } from './clone-from-url.ts';
import {
  discardImportFiles,
  placeImport,
  prepareImport,
  type ImportTarget,
  type OnPhase,
} from './import-repository.ts';

const hostName = 'git.example.com';
const url = { host: hostName, path: '/team/project.git' };
const mebibyte = 1024 * 1024;
const signal = () => AbortSignal.timeout(25_000);

let source: SourceRepository;
let reposDir: string;
let target: ImportTarget;
let phases: ImportPhase[];
let hosts: GitHost[];

beforeEach(async () => {
  source = await aSourceRepository();
  reposDir = await mkdtemp(join(tmpdir(), 'crewboard-import-url-'));
  target = {
    orgId: OrgId.generate(systemIdGenerator),
    projectId: ProjectId.generate(systemIdGenerator),
    importId: ImportId.generate(systemIdGenerator),
  };
  phases = [];
  hosts = [];
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.close()));
  await source.remove();
  await rm(reposDir, { recursive: true, force: true });
});

async function aHost(
  answer: Answer,
  more: {
    readonly names?: readonly string[];
    readonly address?: string;
    readonly port?: number;
  } = {},
): Promise<GitHost> {
  const { names = [hostName], ...where } = more;
  const certificate = loopbackCertificate(...names);
  const host = await aGitHost({ certificate, folder: reposDir, answer, ...where });
  hosts.push(host);
  return host;
}

const note: OnPhase = (phase) => {
  phases.push(phase);
  return Promise.resolve();
};
const importFrom = (
  network: CloneNetwork,
  options: {
    readonly allowedHosts?: readonly string[];
    readonly maxBytes?: number;
    readonly onPhase?: OnPhase;
    readonly git?: SourceRepository['git'];
  } = {},
) =>
  prepareImport(
    {
      ...{ git: options.git ?? source.git, reposDir, maxBytes: options.maxBytes ?? mebibyte },
      clone: { allowedHosts: options.allowedHosts ?? [hostName], network },
    },
    target,
    { source: 'url', url, bytes: 0 },
    options.onPhase ?? note,
    signal(),
  );
const refusal = (reason: string) => ({ ok: false, error: { code: 'ImportRefused', reason } });

/** A bundle of the source's `refs`, as bytes. */
async function bundleOf(...refs: readonly string[]): Promise<Buffer> {
  await source.upload(reposDir, target, ...refs);
  const path = importUploadPath(reposDir, target.orgId, target.importId);
  const bundle = await readFile(path);
  // So that nothing but the host can be where the import gets it from.
  await rm(path);
  return bundle;
}
const inProject = async (...args: readonly string[]) => {
  const at = `--git-dir=${repositoryPath(reposDir, target.orgId, target.projectId)}`;
  return (await source.git.run([at, ...args], { signal: signal() })).trim();
};

describe('importing from an address', { timeout: 30_000 }, () => {
  it('keeps the default branch’s whole history as main, and nothing else the host sends', async () => {
    const second = await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    const third = await source.commitTo('refs/heads/main', { 'b.md': 'Two.' }, second);
    const other = await source.commitTo('refs/heads/other', { 'c.md': 'Not this.' }, second);
    await source.commitTo('refs/heads/crewboard/a/b', { 'd.md': 'Nor this.' }, second);
    await source.run('tag', 'v1', third);
    const host = await aHost(offeringBundle(await bundleOf('HEAD', '--all')));

    expect(await importFrom(host.network)).toEqual({ ok: true, value: third });
    await placeImport({ reposDir }, target);
    expect(await inProject('rev-list', 'HEAD')).toBe([third, second, source.first].join('\n'));
    expect(await inProject('for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    await expect(inProject('cat-file', '-e', other)).rejects.toThrow('cat-file failed');
    // Neither the address nor the host's certificate stays in the repository.
    expect(await inProject('config', '--list')).not.toMatch(/example|http/);
    expect(phases).toEqual(['fetching', 'checking', 'finishing']);
    expect(host.requests).toEqual([
      'GET /team/project.git/info/refs?service=git-upload-pack',
      'POST /team/project.git/git-upload-pack',
    ]);
  });

  it('goes to the next address of a name when the first does not answer', async () => {
    const host = await aHost(offeringBundle(await bundleOf('HEAD', 'main')));
    const lookup = () => Promise.resolve(['127.0.0.2', '127.0.0.1']);
    expect(await importFrom({ ...host.network, lookup })).toMatchObject({ ok: true });
  });

  it('stays at the address that was checked when the name changes its answer', async () => {
    const host = await aHost(offeringBundle(await bundleOf('HEAD', 'main')));
    const elsewhere = await aHost(withStatus(404), { address: '127.0.0.2', port: host.port });
    let lookups = 0;
    const lookup = () => {
      lookups += 1;
      return Promise.resolve([lookups === 1 ? '127.0.0.1' : '127.0.0.2']);
    };
    expect(await importFrom({ ...host.network, lookup })).toMatchObject({ ok: true });
    expect(lookups).toBe(1);
    expect(elsewhere.connections()).toBe(0);
  });
});

describe('checking a clone as a bundle is checked', { timeout: 30_000 }, () => {
  const commitTree = async (entries: Parameters<typeof treeBody>[0]) => {
    const tree = await source.writeObject('tree', treeBody(entries));
    const commit = await source.run('commit-tree', tree, '-m', 'Example work');
    await source.run('update-ref', 'refs/heads/main', commit);
    return commit;
  };

  it.each([
    { levels: 7, width: 10, leaves: 'files' },
    { levels: 9, width: 10, leaves: 'nothing' },
  ] as const)('stops counting $leaves, $levels levels deep', async (shape) => {
    await aTreeBomb(source, shape);
    const host = await aHost(offeringBundle(await bundleOf('HEAD', 'main')));
    expect(await importFrom(host.network)).toMatchObject(refusal('too_many_files'));
    expect(phases.at(-1)).toBe('checking');
  });

  it('refuses an unsafe name, and only warns of a mode an old tool wrote', async () => {
    const file = await source.writeObject('blob', Buffer.from('x'));
    await commitTree([{ mode: '100644', name: '.git', id: file }]);
    const unsafe = await aHost(offeringBundle(await bundleOf('HEAD', 'main')));
    expect(await importFrom(unsafe.network)).toMatchObject(refusal('damaged'));

    const folder = await source.writeObject(
      'tree',
      treeBody([{ mode: '100644', name: 'a', id: file }]),
    );
    const commit = await commitTree([{ mode: '040000', name: 'docs', id: folder }]);
    const old = await aHost(offeringBundle(await bundleOf('HEAD', 'main')));
    expect(await importFrom(old.network)).toEqual({ ok: true, value: commit });
  });

  it('stops git before a tiny pack’s file fills the worker’s memory', async () => {
    const large = await aHost(offeringBundle(aDeltaBomb(44)));
    expect(await importFrom(large.network)).toMatchObject(refusal('damaged'));
    expect(new Set(phases)).toEqual(new Set(['fetching']));
    // The same pack with a smaller file is a good one, so its size alone was refused.
    const small = await aHost(offeringBundle(aDeltaBomb(2)));
    expect(await importFrom(small.network)).toMatchObject({ ok: true });
  });

  it('refuses a repository larger on disk than the limit', async () => {
    const host = await aHost(offeringBundle(await bundleOf('HEAD', 'main')));
    expect(await importFrom(host.network, { maxBytes: 1 })).toMatchObject(refusal('too_large'));
  });
});

describe('refusing an address before anything is sent', { timeout: 30_000 }, () => {
  const good = async () => aHost(offeringBundle(await bundleOf('HEAD', 'main')));

  it('counts the requests of an import that is not refused', async () => {
    const host = await good();
    expect(await importFrom(host.network)).toMatchObject({ ok: true });
    expect(host.connections()).toBeGreaterThan(0);
    expect(host.requests.length).toBeGreaterThan(0);
  });

  it.each([
    ['any host while none is allowed', [], 'url_imports_off'],
    ['a host that is not listed', ['example.com', 'code.example.org'], 'host_not_allowed'],
  ])('refuses %s, without even looking it up', async (_name, allowedHosts, reason) => {
    const host = await good();
    let lookups = 0;
    const lookup = () => {
      lookups += 1;
      return Promise.resolve(['127.0.0.1']);
    };
    const result = await importFrom({ ...host.network, lookup }, { allowedHosts });
    expect(result).toMatchObject(refusal(reason));
    expect([lookups, host.connections()]).toEqual([0, 0]);
  });

  it.each([
    ['this machine', ['127.0.0.1']],
    ['this machine, as IPv4 inside IPv6', ['::ffff:127.0.0.1']],
    ['this machine behind NAT64', ['64:ff9b::7f00:1']],
    ['a private network', ['10.0.0.1']],
    ['a public address, and this machine', ['8.8.8.8', '127.0.0.1']],
  ])('refuses a name that leads to %s', async (_name, addresses) => {
    const host = await good();
    const lookup = () => Promise.resolve(addresses);
    const network = { ...host.network, lookup, isAllowedAddress: isPublicAddress };
    expect(await importFrom(network)).toMatchObject(refusal('address_not_allowed'));
    expect(host.connections()).toBe(0);
  });

  it('lets git use https only', async () => {
    let requests = 0;
    const plain = createServer((_request, response) => {
      requests += 1;
      response.end();
    });
    plain.on('connection', () => {
      requests += 1;
    });
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
    // Safe: a server that listens on a TCP port has an AddressInfo.
    const { port } = plain.address() as AddressInfo;
    try {
      const settings = cloneSettings({ url, address: '127.0.0.1' }, { port });
      const at = `--git-dir=${source.gitDir}`;
      for (const [protocol, address] of [
        ['http', `http://${hostName}:${String(port)}/project`],
        ['git', `git://127.0.0.1:${String(port)}/project`],
        ['ssh', `ssh://127.0.0.1:${String(port)}/project`],
        ['file', `file://${source.gitDir}`],
        ['ext', 'ext::git --version'],
      ] as const) {
        const fetch = source.git.run([at, ...settings, 'fetch', address, 'HEAD'], {
          signal: signal(),
        });
        await expect(fetch).rejects.toThrow(`transport '${protocol}' not allowed`);
      }
      expect(requests).toBe(0);
    } finally {
      plain.close();
    }
  });

  it('refuses a certificate it has no reason to trust, whatever the environment says', async () => {
    const host = await good();
    const { certificateFile, ...untrusting } = host.network;
    const asked = { GIT_SSL_NO_VERIFY: '1', GIT_SSL_CAINFO: certificateFile };
    const git = createGit({ timeoutMs: 20_000, host: { ...process.env, ...asked } });
    expect(await importFrom(untrusting, { git })).toMatchObject(refusal('host_unreachable'));
    expect(host.requests).toEqual([]);

    const misnamed = await aHost(withStatus(404), { names: ['code.example.org'] });
    expect(await importFrom(misnamed.network)).toMatchObject(refusal('host_unreachable'));
    expect(misnamed.requests).toEqual([]);
  });

  it('follows no redirect', async () => {
    const elsewhere = await aHost(withStatus(404));
    const location = `https://${hostName}:${String(elsewhere.port)}/team/project.git/info/refs`;
    for (const status of [301, 302, 307, 308]) {
      const host = await aHost(withStatus(status, { location }));
      expect(await importFrom(host.network)).toMatchObject(refusal('redirected'));
    }
    expect(elsewhere.connections()).toBe(0);
  });

  it('does not go where a plain file server says its objects are', async () => {
    const elsewhere = await aHost(withStatus(404));
    const commit = '1'.repeat(40);
    const files: Readonly<Record<string, string>> = {
      '/info/refs': `${commit}\trefs/heads/main\n`,
      '/HEAD': 'ref: refs/heads/main\n',
      '/objects/info/http-alternates': `https://${hostName}:${String(elsewhere.port)}/objects\n`,
    };
    const host = await aHost((request, response) => {
      const path = (request.url ?? '').replace(url.path, '').replace(/\?.*/, '');
      const file = files[path];
      response.writeHead(file === undefined ? 404 : 200).end(file);
    });
    expect(await importFrom(host.network)).toMatchObject({ ok: false });
    expect(host.requests).toContain(`GET ${url.path}/objects/info/http-alternates`);
    expect(elsewhere.connections()).toBe(0);
  });
});

describe('saying why an address could not be cloned', { timeout: 30_000 }, () => {
  const commit = '1'.repeat(40);
  const nothing = (response: { end: () => unknown }) => {
    response.end();
  };

  it.each<[string, Answer, string]>([
    [
      'that needs a password',
      withStatus(401, { 'www-authenticate': 'Basic realm="example"' }),
      'repository_unavailable',
    ],
    ['that is forbidden', withStatus(403), 'repository_unavailable'],
    ['with nothing there', withStatus(404), 'repository_unavailable'],
    ['of a host with a fault', withStatus(500), 'host_unreachable'],
    [
      'of a web page',
      withStatus(200, { 'content-type': 'text/html' }, '<html>'),
      'empty_repository',
    ],
    ['of a repository without commits', offering({ refs: [] }, nothing), 'empty_repository'],
    [
      'of a SHA-256 repository',
      offering({ refs: [['HEAD', '1'.repeat(64)]], objectFormat: 'sha256' }, nothing),
      'unsupported_object_format',
    ],
    ['that sends no pack', offering({ refs: [['HEAD', commit]] }, nothing), 'damaged'],
  ])('names the reason for one %s', async (_name, answer, reason) => {
    const host = await aHost(answer);
    expect(await importFrom(host.network)).toMatchObject(refusal(reason));
  });

  it('knows the repository of a shallow clone', async () => {
    const second = await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    const tip = await source.commitTo('refs/heads/main', { 'a.md': 'Two.' }, second);
    const at = join(reposDir, 'shallow.git');
    const from = `file://${source.gitDir.replaceAll('\\', '/').replace(/^(?!\/)/, '/')}`;
    const run = (...args: readonly string[]) => source.git.run(args, { signal: signal() });
    await run('clone', '--bare', '--quiet', '--depth=1', from, at);
    const path = join(reposDir, 'shallow.bundle');
    await run(`--git-dir=${at}`, 'bundle', 'create', '--quiet', path, 'HEAD', 'main');
    const host = await aHost(offeringBundle(await readFile(path), { shallow: [tip] }));
    expect(await importFrom(host.network)).toMatchObject(refusal('shallow_history'));
  });

  it('refuses a pack that is cut off', async () => {
    const host = await aHost(offeringBundle(await bundleOf('HEAD', 'main'), { cutAt: -30 }));
    expect(await importFrom(host.network)).toMatchObject({ ok: false });
  });

  it('says so when nothing answers', async () => {
    const host = await aHost(withStatus(404));
    await host.close();
    expect(await importFrom(host.network)).toMatchObject(refusal('host_unreachable'));
  });
});

describe('stopping a clone', { timeout: 30_000 }, () => {
  const expectGitGone = async (host: GitHost) => {
    await expect.poll(() => host.open()).toBe(0);
    await discardImportFiles({ reposDir }, target);
    await sleep(300);
    expect(await readdir(join(reposDir, '.tmp'))).toEqual([]);
  };

  it('ends git at the size limit, and leaves nothing behind', async () => {
    const host = await aHost(offeringWithoutEnd({ fileBytes: mebibyte / 4, pauseMs: 1 }));
    const result = await importFrom(host.network, { maxBytes: 4 * mebibyte });
    expect(result).toMatchObject(refusal('too_large'));
    await expectGitGone(host);
    const project = repositoryPath(reposDir, target.orgId, target.projectId);
    await expect(readdir(project)).rejects.toThrow('ENOENT');
  });

  it('says how much has arrived, and ends git once the attempt is no longer the current one', async () => {
    const host = await aHost(offeringWithoutEnd({ fileBytes: 32 * 1024, pauseMs: 20 }));
    const received: (number | undefined)[] = [];
    const onPhase: OnPhase = (_phase, bytes) => {
      received.push(bytes);
      return received.length === 1
        ? Promise.resolve()
        : Promise.reject(new Error('Example: another attempt replaced it.'));
    };
    await expect(importFrom(host.network, { onPhase, maxBytes: 512 * mebibyte })).rejects.toThrow(
      'replaced it',
    );
    expect(received).toEqual([0, expect.any(Number)]);
    expect(received[1]).toBeGreaterThan(64 * 1024);
    await expectGitGone(host);
  });
});
