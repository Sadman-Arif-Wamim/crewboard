// How the runner talks to the sandbox's launcher (ADR 0045): frames over one TCP connection, each a
// length, a type and a payload. Orders and answers are JSON; a program's streams are raw bytes. The
// launcher speaks first, with a random value that an order must repeat, so an order that a dead
// process left in the queue is never obeyed.
import { z } from 'zod';

/**
 * Changes when either side would misread the other, or needs something that an older image does not
 * have. Version 2 has the folder for setup and a limit on the disk.
 */
export const protocolVersion = 2;

/** The port the launcher listens on, inside the sandbox's own network. */
export const launcherPort = 7070;

/**
 * Where a project's setup command keeps its caches and temporary files, inside the sandbox (ADR
 * 0054): on disk, because a package manager needs more than fits in the memory behind /tmp. Emptied
 * after every program.
 */
export const setupFolder = '/var/lib/crewboard-setup';

const frameTypes = {
  hello: 1,
  order: 2,
  started: 3,
  stdin: 4,
  stdinEnd: 5,
  stdout: 6,
  stderr: 7,
  stop: 8,
  answer: 9,
} as const;
export type FrameType = keyof typeof frameTypes;

export interface Frame {
  readonly type: FrameType;
  readonly payload: Buffer;
}

/** The most one frame may hold. Longer streams are cut into several. */
export const maxFrameBytes = 1024 * 1024;
const headerBytes = 5;

const nameOf = new Map<number, FrameType>(
  Object.entries(frameTypes).map(([name, code]) => [code, name as FrameType]),
);

/** The other side sent something that is not this protocol. */
export class ProtocolError extends Error {
  override readonly name = 'ProtocolError';
}

export function encodeFrame(type: FrameType, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > maxFrameBytes) {
    throw new ProtocolError(`A ${type} frame is larger than ${String(maxFrameBytes)} bytes.`);
  }
  const header = Buffer.alloc(headerBytes);
  header.writeUInt32BE(payload.length, 0);
  header.writeUInt8(frameTypes[type], 4);
  return Buffer.concat([header, payload]);
}

export function encodeJson(type: FrameType, value: unknown): Buffer {
  return encodeFrame(type, Buffer.from(JSON.stringify(value), 'utf8'));
}

/** A stream's bytes as frames of at most `maxFrameBytes` each. */
export function encodeStream(type: 'stdin' | 'stdout' | 'stderr', bytes: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let start = 0; start < bytes.length; start += maxFrameBytes) {
    frames.push(encodeFrame(type, bytes.subarray(start, start + maxFrameBytes)));
  }
  return frames;
}

/** Cuts received bytes into frames, keeping an unfinished one for the next call. */
export function createFrameReader(): (chunk: Buffer) => readonly Frame[] {
  let kept: Buffer[] = [];
  let keptBytes = 0;
  /** How many bytes are needed before anything can be read, so chunks are joined only then. */
  let needed = headerBytes;
  return (chunk) => {
    kept.push(chunk);
    keptBytes += chunk.length;
    if (keptBytes < needed) {
      return [];
    }
    let rest = Buffer.concat(kept);
    const frames: Frame[] = [];
    needed = headerBytes;
    while (rest.length >= headerBytes) {
      const length = rest.readUInt32BE(0);
      const type = nameOf.get(rest.readUInt8(4));
      if (type === undefined || length > maxFrameBytes) {
        throw new ProtocolError('Received bytes that are not a frame.');
      }
      if (rest.length < headerBytes + length) {
        needed = headerBytes + length;
        break;
      }
      frames.push({ type, payload: rest.subarray(headerBytes, headerBytes + length) });
      rest = rest.subarray(headerBytes + length);
    }
    kept = [rest];
    keptBytes = rest.length;
    return frames;
  };
}

/** The part of the hello that every version has, read first to tell an older image from a fault. */
export const helloVersionSchema = z.looseObject({ version: z.number().int() });

/** What the launcher says first. */
export const helloSchema = z.strictObject({
  version: z.literal(protocolVersion),
  /** Made anew each time the launcher starts, so the runner knows to check the sandbox again. */
  instance: z.string().min(1),
  nonce: z.string().min(1),
});
export type Hello = z.infer<typeof helloSchema>;

/** One order per connection. */
export const orderSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('start'),
    nonce: z.string(),
    command: z.tuple([z.string().min(1)], z.string()),
    env: z.record(z.string(), z.string()),
  }),
  /** Which of these programs the sandbox has, and where. */
  z.strictObject({
    kind: z.literal('find'),
    nonce: z.string(),
    programs: z.array(z.string().min(1)).max(64),
  }),
  /** Empties the workspace and the temporary folders. */
  z.strictObject({ kind: z.literal('empty'), nonce: z.string() }),
]);
export type Order = z.infer<typeof orderSchema>;

export const stopSchema = z.strictObject({ grace_ms: z.number().int().min(0).max(60_000) });

/**
 * How an order ended. The answer to `start` comes only once every process of the program is dead
 * and its temporary files are gone.
 */
export const answerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('exited'),
    exit_code: z.number().int().nullable(),
    signal: z.string().nullable(),
  }),
  z.strictObject({ kind: z.literal('not-started'), message: z.string() }),
  z.strictObject({ kind: z.literal('found'), paths: z.array(z.string().nullable()) }),
  z.strictObject({ kind: z.literal('emptied') }),
]);
export type Answer = z.infer<typeof answerSchema>;

/** Parses a frame's JSON; anything else is a fault of the other side's. */
export function parseJson<T>(schema: z.ZodType<T>, frame: Frame): T {
  let json: unknown;
  try {
    json = JSON.parse(frame.payload.toString('utf8'));
  } catch {
    throw new ProtocolError(`A ${frame.type} frame is not JSON.`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ProtocolError(`A ${frame.type} frame has the wrong shape.`);
  }
  return parsed.data;
}
