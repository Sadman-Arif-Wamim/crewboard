// Writes the server's OpenAPI description to the path given, for the SDK to be generated from.
// With --check it writes nothing and exits 1 if the file differs, which is how CI catches a
// committed SDK that no longer matches the API.
import { readFile, writeFile } from 'node:fs/promises';
import { buildOpenApiDocument, serializeOpenApiDocument } from './openapi-document.ts';

export type SyncOutcome = 'written' | 'unchanged' | 'stale';

/** Writes `content` to `path`, or with `check` only reports whether the file already holds it. */
export async function syncGeneratedFile(options: {
  readonly path: string;
  readonly content: string;
  readonly check: boolean;
}): Promise<SyncOutcome> {
  const current = await readFile(options.path, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (current === options.content) {
    return 'unchanged';
  }
  if (options.check) {
    return 'stale';
  }
  await writeFile(options.path, options.content, 'utf8');
  return 'written';
}

async function main(args: readonly string[]): Promise<number> {
  const paths = args.filter((arg) => arg !== '--check');
  const [path] = paths;
  if (path === undefined || paths.length > 1) {
    process.stderr.write('Usage: node src/openapi-cli.ts <output path> [--check]\n');
    return 2;
  }
  const outcome = await syncGeneratedFile({
    path,
    content: serializeOpenApiDocument(await buildOpenApiDocument()),
    check: args.includes('--check'),
  });
  if (outcome === 'stale') {
    process.stderr.write(
      `${path} does not match the server's OpenAPI description. Run \`pnpm sdk:generate\` and commit the result.\n`,
    );
    return 1;
  }
  process.stdout.write(`${path}: ${outcome}\n`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
