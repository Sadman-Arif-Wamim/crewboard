import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { nulEntries } from './nul-entries.ts';

/** Splits `text` given in chunks that end at the places in `cuts`. */
function entriesOf(text: Buffer, cuts: readonly number[], mostBytes = 1_000): string[] {
  const found: string[] = [];
  const reader = nulEntries(mostBytes, (entry) => found.push(entry.toString('utf8')));
  const ends = [...cuts.map((cut) => cut % (text.length + 1)).toSorted((a, b) => a - b)];
  let from = 0;
  for (const end of [...ends, text.length]) {
    reader.read(text.subarray(from, end));
    from = end;
  }
  return found;
}

describe('nulEntries', () => {
  it('finds the same entries however the output is cut into chunks', () => {
    const word = fc.string({ unit: 'grapheme', maxLength: 12 }).map((s) => s.replaceAll('\0', ''));
    fc.assert(
      fc.property(fc.array(word), fc.array(fc.nat(), { maxLength: 20 }), (words, cuts) => {
        const text = Buffer.from(words.map((entry) => `${entry}\0`).join(''));
        expect(entriesOf(text, cuts)).toEqual(words);
      }),
    );
  });

  it('keeps no more of an entry than it is asked to, and finds the next one', () => {
    const text = Buffer.from(`${'x'.repeat(50)}\0next\0`);
    for (let cut = 0; cut <= text.length; cut += 1) {
      expect(entriesOf(text, [cut], 8)).toEqual(['xxxxxxxx', 'next']);
    }
  });

  it('hands over nothing for an entry that never ends', () => {
    expect(entriesOf(Buffer.from('one\0tw'), [2])).toEqual(['one']);
  });
});
