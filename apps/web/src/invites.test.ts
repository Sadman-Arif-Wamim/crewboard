import { describe, expect, it } from 'vitest';
import { inviteRefusalWords } from './invites.ts';

const refused = (code?: string) =>
  ({ kind: 'refused', status: 409, ...(code === undefined ? {} : { code }) }) as const;

describe('inviteRefusalWords', () => {
  it('says why, and what to do about it', () => {
    expect(inviteRefusalWords(refused('TooManyInvites'))).toContain('Revoke one first');
    expect(inviteRefusalWords(refused('AdminRequired'))).toContain('Only an admin');
    expect(inviteRefusalWords(refused('NotAMember'))).toContain('no longer belong');
    expect(inviteRefusalWords(refused('InviteTokenTaken'))).toContain('Try again');
    expect(inviteRefusalWords(refused())).toContain('Try again');
  });
});
