import { err, ok, type Brand, type Result } from '@crewboard/kernel';
import type { InvalidName, NameField } from './errors.ts';

/** How a person is shown to others. The only thing sign-up asks for: no email, no password. */
export type DisplayName = Brand<string, 'DisplayName'>;

/** The name of an organization. */
export type OrganizationName = Brand<string, 'OrganizationName'>;

/** The longest name, in Unicode code points, as the database checks it. */
export const maxNameLength = 200;

const controlCharacter = /\p{Cc}/u;

const fieldLabels = {
  displayName: 'display name',
  organizationName: 'organization name',
  projectName: 'project name',
  ticketTitle: 'ticket title',
  briefTitle: 'brief title',
} as const satisfies Record<NameField, string>;

/** The rules every name follows, for this package's parsers of names. */
export function parseName(field: NameField, input: string): Result<string, InvalidName> {
  const name = input.normalize('NFC').trim();
  const length = Array.from(name).length;
  if (length === 0 || length > maxNameLength || controlCharacter.test(name)) {
    return err({
      code: 'InvalidName',
      message: `The ${fieldLabels[field]} must be 1 to ${String(maxNameLength)} characters, without control characters.`,
      field,
    });
  }
  return ok(name);
}

/** Parses a display name: trimmed, 1 to 200 characters, no control characters. */
export function parseDisplayName(input: string): Result<DisplayName, InvalidName> {
  const name = parseName('displayName', input);
  // Safe: parseName is the definition of a valid display name.
  return name.ok ? ok(name.value as DisplayName) : name;
}

/** Parses an organization name, by the same rules as a display name. */
export function parseOrganizationName(input: string): Result<OrganizationName, InvalidName> {
  const name = parseName('organizationName', input);
  // Safe: parseName is the definition of a valid organization name.
  return name.ok ? ok(name.value as OrganizationName) : name;
}
