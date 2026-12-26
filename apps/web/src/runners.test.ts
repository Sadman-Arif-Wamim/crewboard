import { describe, expect, it } from 'vitest';
import {
  checkPairingCode,
  lastSeen,
  normalizePairingCode,
  problemLabel,
  refusalOfApprove,
  statusLabel,
  timeLeft,
  leaseLeft,
} from './runners.ts';

const now = Date.parse('2027-01-15T08:00:00.000Z');
const after = (ms: number) => new Date(now + ms).toISOString();

describe('problemLabel', () => {
  it('says what to do about a runner that takes no jobs, and nothing about one that does', () => {
    expect(problemLabel('sandbox_outdated')).toBe('Its sandbox image must be rebuilt');
    expect(problemLabel(null)).toBeUndefined();
  });
});

describe('timeLeft', () => {
  it('rounds up to whole minutes', () => {
    expect(timeLeft(after(600_000), now)).toBe('10 min left');
    expect(timeLeft(after(540_001), now)).toBe('10 min left');
    expect(timeLeft(after(120_000), now)).toBe('2 min left');
    expect(timeLeft(after(60_001), now)).toBe('2 min left');
  });

  it('says less than a minute in the last one, and expired after', () => {
    expect(timeLeft(after(60_000), now)).toBe('Less than a minute left');
    expect(timeLeft(after(1), now)).toBe('Less than a minute left');
    expect(timeLeft(after(0), now)).toBe('Expired');
    expect(timeLeft(after(-5_000), now)).toBe('Expired');
  });
});

describe('lastSeen', () => {
  it('counts minutes, then hours', () => {
    expect(lastSeen(after(0), now)).toBe('Just now');
    expect(lastSeen(after(-59_999), now)).toBe('Just now');
    expect(lastSeen(after(-60_000), now)).toBe('1 min ago');
    expect(lastSeen(after(-3_599_999), now)).toBe('59 min ago');
    expect(lastSeen(after(-3_600_000), now)).toBe('1 h ago');
    expect(lastSeen(after(-86_399_999), now)).toBe('23 h ago');
  });

  it('gives the date once a day has passed, and treats a time ahead as now', () => {
    expect(lastSeen(after(-86_400_000), now)).toBe(
      new Date(now - 86_400_000).toLocaleDateString(undefined, { dateStyle: 'medium' }),
    );
    expect(lastSeen(after(30_000), now)).toBe('Just now');
  });
});

describe('statusLabel', () => {
  it('names each status', () => {
    expect(statusLabel('working')).toBe('Working');
    expect(statusLabel('idle')).toBe('Idle');
    expect(statusLabel('offline')).toBe('Offline');
  });
});

describe('pairing codes', () => {
  it('accepts a code typed loosely', () => {
    expect(normalizePairingCode(' kdpw-7qxm ')).toBe('KDPW7QXM');
    expect(normalizePairingCode('KD PW 7Q XM')).toBe('KDPW7QXM');
    expect(checkPairingCode('kdpw-7qxm')).toBeUndefined();
  });

  it('refuses the wrong length and characters the codes never use', () => {
    const hint = 'Enter the 8-character code from the runner’s log, such as KDPW-7QXM.';
    expect(checkPairingCode('')).toBe(hint);
    expect(checkPairingCode('KDPW-7QX')).toBe(hint);
    expect(checkPairingCode('KDPW-7QXMA')).toBe(hint);
    for (const lookalike of ['0', '1', 'I', 'L', 'O', 'U']) {
      expect(checkPairingCode(`KDPW-7QX${lookalike}`)).toBe(hint);
    }
  });
});

describe('refusalOfApprove', () => {
  const refused = (code: string | undefined) => ({
    kind: 'refused' as const,
    status: 409,
    ...(code === undefined ? {} : { code }),
  });

  it('shows a wrong code on the field', () => {
    expect(refusalOfApprove(refused('PairingCodeMismatch'))).toEqual({
      onCode: true,
      message: 'That is not the code in the runner’s log. Check it and try again.',
    });
  });

  it('explains every other refusal for the whole request', () => {
    expect(refusalOfApprove(refused('PairingLocked'))).toEqual({
      onCode: false,
      message: 'Too many wrong codes were typed. Start the runner again to pair it.',
    });
    expect(refusalOfApprove(refused('PairingExpired'))).toEqual({
      onCode: false,
      message: 'This request has expired. Start the runner again to pair it.',
    });
    for (const code of ['PairingAlreadyApproved', 'PairingAlreadyClaimed']) {
      expect(refusalOfApprove(refused(code))).toEqual({
        onCode: false,
        message: 'This runner was approved already.',
      });
    }
    expect(refusalOfApprove(refused(undefined))).toEqual({
      onCode: false,
      message: 'The runner couldn’t be approved. Try again.',
    });
  });
});

describe('leaseLeft', () => {
  it('counts down in minutes and seconds', () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    expect(leaseLeft('2026-12-19T12:04:12.000Z', now)).toBe('04:12');
    expect(leaseLeft('2026-12-19T12:00:00.000Z', now)).toBe('Expired');
  });
});
