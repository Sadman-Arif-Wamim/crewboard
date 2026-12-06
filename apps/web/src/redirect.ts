/** Where people go after signing in when no safe destination was given. */
export const defaultDestination = '/board';

/**
 * A path on this site with a single leading slash: no `//` or backslash anywhere that could
 * make a browser treat it as another host, and no control characters, which URL parsing
 * strips (so `/\t/evil.example` would become `//evil.example`).
 */
function isSingleSlashPath(value: string): boolean {
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return false;
  }
  return Array.from(value).every((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code > 0x1f && code !== 0x7f;
  });
}

/**
 * Where to send someone after they sign in: a path on this site only. The value must be a
 * single-slash path both as given and once percent-decoded, and must resolve to `origin`;
 * anything else, such as `//evil.example`, `/\evil.example`, an absolute or `javascript:`
 * URL, or `%2F%2Fevil.example`, is dropped, so the sign-in page cannot send people elsewhere.
 */
export function safeRedirectPath(value: unknown, origin: string): string | undefined {
  if (typeof value !== 'string' || !isSingleSlashPath(value)) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Malformed percent-encoding: not a path anyone could have been sent to by the board.
    return undefined;
  }
  if (!isSingleSlashPath(decoded) || !URL.canParse(value, origin)) {
    return undefined;
  }
  const url = new URL(value, origin);
  return url.origin === origin ? `${url.pathname}${url.search}${url.hash}` : undefined;
}

/** The safe destination for `value`, or the board. Checked again right before navigating. */
export function destinationOf(value: unknown, origin: string): string {
  return safeRedirectPath(value, origin) ?? defaultDestination;
}
