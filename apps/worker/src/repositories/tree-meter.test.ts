import { describe, expect, it } from 'vitest';
import { treeMeter } from './tree-meter.ts';

const object = 'a'.repeat(40);
const listing = Buffer.from(
  [
    `040000 tree ${object}       -\tdocs`,
    `100644 blob ${object}      12\tdocs/a file\nwith a line break.md`,
    `120000 blob ${object}       5\tlink`,
    `160000 commit ${object}       -\tvendor/${'long-'.repeat(60)}name`,
    `100755 blob ${object} 3000000000\t§.sh`,
    '',
  ].join('\0'),
);

describe('treeMeter', () => {
  // One byte at a time is the worst way a listing can be cut.
  it.each([1, 7, 130, listing.length])('counts entries cut into chunks of %i bytes', (length) => {
    const meter = treeMeter();
    let totals = meter.read(Buffer.alloc(0));
    for (let at = 0; at < listing.length; at += length) {
      totals = meter.read(listing.subarray(at, at + length));
    }
    expect(totals).toEqual({ files: 4, folders: 1, bytes: 3_000_000_017 });
  });

  it('refuses a listing it cannot read, rather than count it as nothing', () => {
    expect(() => treeMeter().read(Buffer.from('something else\0'))).toThrow('does not parse');
  });
});
