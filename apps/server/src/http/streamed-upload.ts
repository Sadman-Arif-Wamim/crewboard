// Request bodies that are files, such as git bundles. They are streamed to disk, never held in memory,
// under a size cap and a limit on how long the sender may pause.
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ServerProblemCode } from './problems.ts';

/** How long a sender may send nothing before its upload is given up. */
const defaultStallMs = 60_000;

/** A body the server would not take, answered with the problem for `problemCode`. */
export class UploadRefused extends Error {
  override readonly name = 'UploadRefused';
  readonly problemCode: ServerProblemCode;

  constructor(problemCode: ServerProblemCode, message: string) {
    super(message);
    this.problemCode = problemCode;
  }
}

/** Where a body was saved, and its size. */
export interface SavedUpload {
  readonly path: string;
  readonly bytes: number;
}

export interface UploadOptions {
  /** The media type the body must have, such as a git bundle's. */
  readonly contentType: string;
  /** The largest body accepted; a larger one is refused before it is fully read. */
  readonly maxBytes: number;
  /** The folder the body is saved in, which exists. */
  readonly folderOf: (request: FastifyRequest) => string;
  /** The problem a body over `maxBytes` gets. */
  readonly tooLarge: { readonly code: ServerProblemCode; readonly detail: string };
  /** Defaults to one minute. */
  readonly stallMs?: number;
}

/**
 * Makes `app` save bodies of the content type, and returns where a request's body is. The parsed
 * body is its SHA-256 and size, which stand for it in the request's idempotency fingerprint, so a
 * retry of the same file under the same key replays. The file is removed once the response is sent
 * or the client goes away, unless the route has moved it.
 */
export function acceptUploads(
  app: FastifyInstance,
  options: UploadOptions,
): (request: FastifyRequest) => SavedUpload | undefined {
  const stallMs = options.stallMs ?? defaultStallMs;
  const saved = new WeakMap<FastifyRequest, SavedUpload>();
  const remove = async (request: FastifyRequest) => {
    const upload = saved.get(request);
    if (upload !== undefined) {
      saved.delete(request);
      await rm(upload.path, { force: true });
    }
  };
  app.addHook('onResponse', remove);
  app.addHook('onRequestAbort', remove);

  const save = async (request: FastifyRequest, payload: NodeJS.ReadableStream): Promise<string> => {
    const tooLarge = () => new UploadRefused(options.tooLarge.code, options.tooLarge.detail);
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      throw tooLarge();
    }
    const path = join(options.folderOf(request), `${randomUUID()}.part`);
    saved.set(request, { path, bytes: 0 });
    const hash = createHash('sha256');
    let bytes = 0;
    const stalled = new AbortController();
    const timer = setTimeout(() => {
      stalled.abort();
    }, stallMs);
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        timer.refresh();
        bytes += chunk.length;
        if (bytes > options.maxBytes) {
          callback(tooLarge());
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      const file = createWriteStream(path, { flags: 'wx', mode: 0o600 });
      await pipeline(payload, counted, file, { signal: stalled.signal });
    } catch (error) {
      await remove(request);
      throw stalled.signal.aborted
        ? new UploadRefused('UploadStalled', 'The upload stopped arriving. Send it again.')
        : error;
    } finally {
      clearTimeout(timer);
    }
    saved.set(request, { path, bytes });
    return `sha256=${hash.digest('hex')};bytes=${String(bytes)}`;
  };
  // In a scope of its own, a route may take a type another route of the server takes too.
  if (app.hasContentTypeParser(options.contentType)) {
    app.removeContentTypeParser(options.contentType);
  }
  app.addContentTypeParser(options.contentType, save);
  return (request) => saved.get(request);
}
