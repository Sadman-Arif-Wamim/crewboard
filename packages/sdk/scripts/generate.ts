// Generates src/generated/schema.ts from openapi.json, which the server writes (`pnpm
// sdk:generate` runs both steps). With --check it writes nothing and exits 1 if the committed
// file differs, which is how CI catches an SDK that no longer matches the API.
import { readFile, writeFile } from 'node:fs/promises';
import openapiTS, { astToString } from 'openapi-typescript';

const documentPath = new URL('../openapi.json', import.meta.url);
const schemaPath = new URL('../src/generated/schema.ts', import.meta.url);

const header = `// Generated from openapi.json by \`pnpm sdk:generate\`. Do not edit.\n\n`;

export type SyncOutcome = 'written' | 'unchanged' | 'stale';

/** Writes `content` to `path`, or with `check` only reports whether the file already holds it. */
export async function syncGeneratedFile(options: {
  readonly path: URL;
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

/** The TypeScript types for an OpenAPI document, as the committed file holds them. */
export async function generateSchema(documentJson: string): Promise<string> {
  const document: unknown = JSON.parse(documentJson);
  if (typeof document !== 'object' || document === null) {
    throw new Error('openapi.json does not hold an OpenAPI document.');
  }
  // Safe: openapi-typescript validates the document itself and throws on anything else.
  const ast = await openapiTS(document as Parameters<typeof openapiTS>[0]);
  return `${header}${astToString(ast).trimEnd()}\n`;
}

async function main(args: readonly string[]): Promise<number> {
  const check = args.includes('--check');
  if (args.some((arg) => arg !== '--check')) {
    process.stderr.write('Usage: node scripts/generate.ts [--check]\n');
    return 2;
  }
  const outcome = await syncGeneratedFile({
    path: schemaPath,
    content: await generateSchema(await readFile(documentPath, 'utf8')),
    check,
  });
  if (outcome === 'stale') {
    process.stderr.write(
      'packages/sdk/src/generated/schema.ts does not match openapi.json. Run `pnpm sdk:generate` and commit the result.\n',
    );
    return 1;
  }
  process.stdout.write(`src/generated/schema.ts: ${outcome}\n`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
