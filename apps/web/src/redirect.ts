const base = 'https://board.invalid';

/**
 * Where to send someone after they sign in: a path on this site only. Anything that could
 * leave the site, such as `//other.example` or an absolute URL, is dropped, so the sign-in
 * page cannot be used to redirect people elsewhere.
 */
export function safeRedirectPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    return undefined;
  }
  if (!URL.canParse(value, base)) {
    return undefined;
  }
  const url = new URL(value, base);
  return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : undefined;
}
