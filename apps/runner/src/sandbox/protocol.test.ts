import { describe, expect, it } from 'vitest';
import {
  createFrameReader,
  encodeFrame,
  encodeJson,
  encodeStream,
  helloSchema,
  maxFrameBytes,
  orderSchema,
  parseJson,
  ProtocolError,
} from './protocol.ts';

describe('frames', () => {
  it('are read back however the bytes are cut', () => {
    const sent = Buffer.concat([
      encodeJson('hello', { example: true }),
      encodeFrame('stdinEnd'),
      ...encodeStream('stdout', Buffer.from('example output')),
    ]);
    for (const size of [1, 3, 7, sent.length]) {
      const read = createFrameReader();
      const frames = [];
      for (let start = 0; start < sent.length; start += size) {
        frames.push(...read(sent.subarray(start, start + size)));
      }
      expect(frames.map(({ type, payload }) => [type, payload.toString()])).toEqual([
        ['hello', '{"example":true}'],
        ['stdinEnd', ''],
        ['stdout', 'example output'],
      ]);
    }
  });

  it('cut a long stream into several, within the limit', () => {
    const frames = encodeStream('stdin', Buffer.alloc(maxFrameBytes * 2 + 1));
    expect(frames).toHaveLength(3);
    expect(() => encodeFrame('stdin', Buffer.alloc(maxFrameBytes + 1))).toThrow(ProtocolError);
  });

  it('refuse an unknown type and a length over the limit, before the payload arrives', () => {
    const unknown = Buffer.from([0, 0, 0, 0, 99]);
    expect(() => createFrameReader()(unknown)).toThrow(ProtocolError);
    expect(() => createFrameReader()(Buffer.from([255, 255, 255, 255, 6]))).toThrow(ProtocolError);
  });
});

describe('parseJson', () => {
  const frame = (value: string) => ({ type: 'order' as const, payload: Buffer.from(value) });

  it('takes only what the schema describes', () => {
    const start = { kind: 'start', nonce: 'n', command: ['node', '-v'], env: {} };
    expect(parseJson(orderSchema, frame(JSON.stringify(start)))).toEqual(start);
    for (const wrong of [
      'not JSON',
      '{}',
      JSON.stringify({ ...start, cwd: '/' }),
      JSON.stringify({ ...start, command: [] }),
    ]) {
      expect(() => parseJson(orderSchema, frame(wrong))).toThrow(ProtocolError);
    }
    expect(() => parseJson(helloSchema, frame('{"version":1,"instance":"i","nonce":"n"}'))).toThrow(
      ProtocolError,
    );
  });
});
