// What every part of a run's result is checked for as it arrives from a runner.
import type { DomainError } from '@crewboard/kernel';

/** A run result that breaks one of its rules; `message` says which. */
export type InvalidRunResult = DomainError<'InvalidRunResult'>;

/** Whether `text` holds a control character other than a line break or a tab. */
export function hasControlCharacters(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if ((code < 0x20 && char !== '\n' && char !== '\t') || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Whether `value` is a whole number, 0 or more. */
export function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
