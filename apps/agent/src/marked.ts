// Text of the project's own, as a question holds it: between tags with a random ID that whoever
// wrote the text could not know, so it cannot close its block (the same rule as for the ticket in
// the runner's prompt). It is passed on exactly as it is, a file's name included.
import { randomBytes } from 'node:crypto';

/** A new ID for one run's tags: 128 random bits, in hexadecimal. */
export function newMarkerId(): string {
  return randomBytes(16).toString('hex');
}

export function marked(
  tag: 'folders' | 'files' | 'file' | 'plan',
  id: string,
  text: string,
): string {
  return `<${tag}-${id}>\n${text}\n</${tag}-${id}>`;
}
