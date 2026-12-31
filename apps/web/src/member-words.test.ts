import { describe, expect, it } from 'vitest';
import {
  isDoneAlready,
  joinedOn,
  memberRefusalWords,
  type MemberChange,
  type MemberInDialog,
} from './member-words.ts';

const member: MemberInDialog = {
  ...{ id: 'ben', display_name: 'Ben Example', role: 'admin' },
  joined_at: '2027-01-15T23:30:00.000Z',
};
const refused = (code: string) => ({ kind: 'refused', status: 403, code }) as const;
const role = (to: 'admin' | 'member', isSelf: boolean): MemberChange => ({
  ...{ kind: 'role', member, to, isSelf },
});

describe('joinedOn', () => {
  it('is a day in the reader’s time zone', () => {
    expect(joinedOn(member.joined_at, { locale: 'en-GB', timeZone: 'UTC' })).toBe('15 Jan 2027');
    expect(joinedOn(member.joined_at, { locale: 'en-GB', timeZone: 'Asia/Tokyo' })).toBe(
      '16 Jan 2027',
    );
  });
});

describe('isDoneAlready', () => {
  it('takes the refusal of a retry for the answer that was lost', () => {
    expect(isDoneAlready({ kind: 'leave', member }, refused('NotAMember'))).toBe(true);
    expect(isDoneAlready({ kind: 'remove', member }, refused('MemberNotFound'))).toBe(true);
    expect(isDoneAlready(role('member', true), refused('AdminRequired'))).toBe(true);
  });

  it('takes no other refusal for one', () => {
    expect(isDoneAlready({ kind: 'leave', member }, refused('LastAdmin'))).toBe(false);
    expect(isDoneAlready({ kind: 'remove', member }, refused('AdminRequired'))).toBe(false);
    expect(isDoneAlready(role('member', false), refused('AdminRequired'))).toBe(false);
    expect(isDoneAlready(role('admin', true), refused('AdminRequired'))).toBe(false);
  });
});

describe('memberRefusalWords', () => {
  it('says why, and what to do about the last admin', () => {
    expect(memberRefusalWords(refused('LastAdmin'))).toContain('Make someone else an admin first');
    expect(memberRefusalWords(refused('AdminRequired'))).toContain('Only an admin');
    expect(memberRefusalWords(refused('NotAMember'))).toContain('You no longer belong');
    expect(memberRefusalWords(refused('MemberNotFound'))).toContain('They no longer belong');
    expect(memberRefusalWords({ kind: 'refused', status: 409 })).toContain('Try again');
  });
});
