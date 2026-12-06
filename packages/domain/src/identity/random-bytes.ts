import type { Random } from '@crewboard/kernel';

/** `length` bytes from `random`, four per draw. `length` is a multiple of 4. */
export function randomBytes(random: Random, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  for (let offset = 0; offset < length; offset += 4) {
    view.setUint32(offset, random.nextUint32());
  }
  return bytes;
}
