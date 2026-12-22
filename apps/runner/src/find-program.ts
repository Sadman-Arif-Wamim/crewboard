// Finds a program as an operating system would, on whichever machine this runs: the runner's own,
// or the sandbox (ADR 0045).
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

const isWindows = process.platform === 'win32';

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, isWindows ? constants.F_OK : constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Where the program is: itself if absolute, else its first match on `path`; undefined if nowhere. */
export async function findProgram(
  program: string,
  path: string | undefined,
): Promise<string | undefined> {
  const folders = isAbsolute(program)
    ? ['']
    : (path ?? '').split(delimiter).filter((folder) => isAbsolute(folder));
  for (const folder of folders) {
    const file = folder === '' ? program : join(folder, program);
    for (const candidate of isWindows ? [file, `${file}.exe`] : [file]) {
      if (await isExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}
