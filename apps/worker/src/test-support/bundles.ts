// Repositories a person could bring, and the bundles they would make of them, for tests of imports.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { CommitId } from '@crewboard/domain';
import { importUploadPath, repositoryPath } from '@crewboard/git';
import { OrgId, ProjectId } from '@crewboard/kernel';
import { systemIdGenerator } from '@crewboard/kernel/system';
import type { ImportTarget } from '../repositories/import-repository.ts';
import { aRepository, commitIdOf, type TestRepository } from './repository.ts';

export interface SourceRepository extends TestRepository {
  readonly gitDir: string;
  /** Commits `files` on `base` and points `ref` at the commit. */
  commitTo(ref: string, files: Readonly<Record<string, string>>, base: CommitId): Promise<CommitId>;
  /** Stores an object git's own commands would refuse to write, and answers its ID. */
  writeObject(type: 'blob' | 'tree' | 'commit', body: Buffer): Promise<string>;
  /** Makes a bundle of `refs` and leaves it where the server leaves the upload of `target`. */
  upload(reposDir: string, target: ImportTarget, ...refs: readonly string[]): Promise<void>;
}

export async function aSourceRepository(): Promise<SourceRepository> {
  const project = {
    orgId: OrgId.generate(systemIdGenerator),
    projectId: ProjectId.generate(systemIdGenerator),
  };
  const repository = await aRepository(project);
  const gitDir = repositoryPath(repository.reposDir, project.orgId, project.projectId);
  return {
    ...repository,
    gitDir,
    commitTo: async (ref, files, base) => {
      const commit = await repository.commit(files, base);
      await repository.run('update-ref', ref, commit);
      return commit;
    },
    writeObject: async (type, body) => {
      const object = Buffer.concat([Buffer.from(`${type} ${String(body.length)}\0`), body]);
      const id = createHash('sha1').update(object).digest('hex');
      const path = join(gitDir, 'objects', id.slice(0, 2), id.slice(2));
      await mkdir(dirname(path), { recursive: true });
      // Objects are read-only once written, and one ID is always the same bytes.
      if (!existsSync(path)) {
        await writeFile(path, deflateSync(object));
      }
      return id;
    },
    upload: async (reposDir, target, ...refs) => {
      const path = importUploadPath(reposDir, target.orgId, target.importId);
      await mkdir(dirname(path), { recursive: true });
      await repository.run('bundle', 'create', '--quiet', path, ...refs);
    },
  };
}

/** A tree object's body: each entry's mode and name, then its object's ID in binary. */
export function treeBody(
  entries: readonly { readonly mode: string; readonly name: string; readonly id: string }[],
): Buffer {
  return Buffer.concat(
    entries.flatMap(({ mode, name, id }) => [
      Buffer.from(`${mode} ${name}\0`),
      Buffer.from(id, 'hex'),
    ]),
  );
}

/**
 * Points `main` at a commit of a few hundred bytes whose tree lists `width ** levels` entries:
 * folders that each hold the next one `width` times. The last ones hold files, or nothing.
 */
export async function aTreeBomb(
  source: SourceRepository,
  shape: { readonly levels: number; readonly width: number; readonly leaves: 'files' | 'nothing' },
): Promise<void> {
  const names = Array.from({ length: shape.width }, (_, index) => String(index));
  const file = await source.writeObject('blob', Buffer.from('x'));
  let tree = await source.writeObject('tree', Buffer.alloc(0));
  for (let level = 0; level < shape.levels; level += 1) {
    const isLeaf = level === 0 && shape.leaves === 'files';
    const entry = isLeaf ? { mode: '100644', id: file } : { mode: '40000', id: tree };
    tree = await source.writeObject('tree', treeBody(names.map((name) => ({ ...entry, name }))));
  }
  const commit = commitIdOf(await source.run('commit-tree', tree, '-m', 'Example bomb'));
  await source.run('update-ref', 'refs/heads/main', commit);
}

/** A number as a pack writes a size: seven bits a byte, the lowest first. */
function packedSize(size: number): Buffer {
  const bytes: number[] = [];
  let rest = size;
  do {
    const next = Math.floor(rest / 128);
    bytes.push((rest % 128) + (next > 0 ? 128 : 0));
    rest = next;
  } while (rest > 0);
  return Buffer.from(bytes);
}

/** An object of a pack: its type and size, what it is a delta of, and its compressed body. */
export function packedObject(type: number, body: Buffer, deltaOf = Buffer.alloc(0)): Buffer {
  const rest = Math.floor(body.length / 16);
  const first = Buffer.from([type * 16 + (body.length % 16) + (rest > 0 ? 128 : 0)]);
  const size = rest > 0 ? packedSize(rest) : Buffer.alloc(0);
  return Buffer.concat([first, size, deltaOf, deflateSync(body)]);
}

/**
 * A valid bundle of under 20 KB whose one file is `copies` times 16 MiB of zeros. It is stored as a
 * delta: a list of instructions to copy a smaller file again and again.
 */
export function aDeltaBomb(copies: number): Buffer {
  const piece = Buffer.alloc(0xff_ff_ff);
  const fileSize = copies * piece.length;
  const idOf = (type: string, body: Buffer) =>
    createHash('sha1')
      .update(`${type} ${String(body.length)}\0`)
      .update(body)
      .digest();
  const file = createHash('sha1').update(`blob ${String(fileSize)}\0`);
  for (let copy = 0; copy < copies; copy += 1) {
    file.update(piece);
  }
  // Copy from the start of the smaller file, as much as one instruction can: all of it.
  const copyAll = Buffer.from([0xf0, 0xff, 0xff, 0xff]);
  const delta = Buffer.concat([
    packedSize(piece.length),
    packedSize(fileSize),
    ...Array.from({ length: copies }, () => copyAll),
  ]);
  const tree = treeBody([{ mode: '100644', name: 'zeros.bin', id: file.digest('hex') }]);
  const person = 'Example <example@crewboard.invalid> 0 +0000';
  const commit = Buffer.from(
    `tree ${idOf('tree', tree).toString('hex')}\nauthor ${person}\ncommitter ${person}\n\nBomb\n`,
  );
  const [commitType, treeType, blobType, deltaType] = [1, 2, 3, 7];
  const header = Buffer.from('PACK\0\0\0\u0002\0\0\0\u0004', 'latin1');
  const pack = Buffer.concat([
    header,
    packedObject(commitType, commit),
    packedObject(treeType, tree),
    packedObject(blobType, piece),
    packedObject(deltaType, delta, idOf('blob', piece)),
  ]);
  return Buffer.concat([
    Buffer.from(`# v2 git bundle\n${idOf('commit', commit).toString('hex')} HEAD\n\n`),
    pack,
    createHash('sha1').update(pack).digest(),
  ]);
}
