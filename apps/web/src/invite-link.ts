// An invite's link is /join#<token>. The part after # is never sent to a server, and the page moves it
// from the address bar into this tab's storage as soon as it has read it (ADR 0060). The server only
// ever gets the token in a request's body, or its hash.

const tokenKey = 'crewboard.invite';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

/** Holds the token when the browser keeps no storage for the site; a reload then loses it. */
const memory: { token: string | undefined } = { token: undefined };

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/** A new link's token, 32 random bytes, and the hash that is sent to the server in its place. */
export async function makeInviteToken(): Promise<{
  readonly token: string;
  readonly tokenHash: string;
}> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return { token: base64url(bytes), tokenHash: base64url(new Uint8Array(hash)) };
}

export function inviteLink(origin: string, token: string): string {
  return `${origin}/join#${token}`;
}

/** Keeps the token of a link that was opened, in this tab only. What is no token forgets the last. */
export function rememberInviteToken(hash: string): void {
  forgetInviteToken();
  if (!tokenPattern.test(hash)) {
    return;
  }
  memory.token = hash;
  try {
    window.sessionStorage.setItem(tokenKey, hash);
  } catch {
    // Storage is blocked or full: the token lasts until the page is reloaded.
  }
}

export function readInviteToken(): string | undefined {
  try {
    return window.sessionStorage.getItem(tokenKey) ?? memory.token;
  } catch {
    return memory.token;
  }
}

/** Once the person joined, or said no. */
export function forgetInviteToken(): void {
  memory.token = undefined;
  try {
    window.sessionStorage.removeItem(tokenKey);
  } catch {
    // Nothing was stored.
  }
}
