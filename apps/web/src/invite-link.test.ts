import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  forgetInviteToken,
  inviteLink,
  makeInviteToken,
  readInviteToken,
  rememberInviteToken,
} from './invite-link.ts';

const token = 'A'.repeat(43);

const bytesOf = (text: string) =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );

function aStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

afterEach(() => {
  forgetInviteToken();
  vi.unstubAllGlobals();
});

describe('makeInviteToken', () => {
  it('makes 32 random bytes, and the hash of those bytes', async () => {
    const [first, second] = [await makeInviteToken(), await makeInviteToken()];
    const bytes = bytesOf(first.token);
    expect(bytes).toHaveLength(32);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    expect(bytesOf(first.tokenHash)).toEqual(new Uint8Array(hash));
    expect(second.token).not.toBe(first.token);
  });
});

describe('inviteLink', () => {
  it('puts the token after #, which no browser sends', () => {
    const link = new URL(inviteLink('https://crewboard.example.com', token));
    expect(link.hash).toBe(`#${token}`);
    expect(`${link.pathname}${link.search}`).toBe('/join');
  });
});

describe('the token of an opened link', () => {
  it('is kept in the tab until it is forgotten', () => {
    vi.stubGlobal('window', { sessionStorage: aStorage() });
    rememberInviteToken(token);
    expect(window.sessionStorage.getItem('crewboard.invite')).toBe(token);
    expect(readInviteToken()).toBe(token);
    forgetInviteToken();
    expect(readInviteToken()).toBeUndefined();
    expect(window.sessionStorage.getItem('crewboard.invite')).toBeNull();
  });

  it.each(['', 'example', `${token}A`, `${token.slice(1)}%`])(
    'is replaced by nothing when a link ends in %j',
    (hash) => {
      vi.stubGlobal('window', { sessionStorage: aStorage() });
      rememberInviteToken(token);
      rememberInviteToken(hash);
      expect(readInviteToken()).toBeUndefined();
    },
  );

  it('lasts as long as the page when the browser blocks storage', () => {
    vi.stubGlobal('window', {
      get sessionStorage(): Storage {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
    rememberInviteToken(token);
    expect(readInviteToken()).toBe(token);
    forgetInviteToken();
    expect(readInviteToken()).toBeUndefined();
  });
});
