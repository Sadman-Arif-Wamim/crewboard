const replacement = '[redacted]';

/**
 * Takes `token` out of text: the whole token, and its signature alone, without which the rest is
 * no token. It guards against an agent repeating its token by accident. One that means to leak it
 * can always write it another way.
 */
export function tokenRedactor(token: string): (text: string) => string {
  const signature = token.slice(token.lastIndexOf('.') + 1);
  return (text) => text.replaceAll(token, replacement).replaceAll(signature, replacement);
}
