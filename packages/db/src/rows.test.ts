import { describe, expect, it } from 'vitest';
import { bytesField } from './rows.ts';

describe('bytesField', () => {
  it('returns a plain Uint8Array copy of the Buffer pg gives back', () => {
    const fromPg = Buffer.from([1, 2, 3]);
    const bytes = bytesField({ hash: fromPg }, 'hash');
    expect(Buffer.isBuffer(bytes)).toBe(false);
    expect(Object.getPrototypeOf(bytes)).toBe(Uint8Array.prototype);
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
    fromPg[0] = 9;
    expect(bytes[0]).toBe(1);
  });

  it('refuses a value that is not bytes', () => {
    expect(() => bytesField({ hash: 'not bytes' }, 'hash')).toThrow('Expected hash to be bytes.');
  });
});
