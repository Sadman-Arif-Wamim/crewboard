import { access } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * The board loads nothing from other origins and runs no inline script or style, so `'self'`
 * covers everything it needs. The other directives do not fall back to `default-src`, so they
 * are set on their own: no `<base>` rewriting, no plugins, no framing and no form posts elsewhere.
 */
export const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

/** Headers sent with every file of the board, the page included. */
export const staticSiteHeaders = {
  'content-security-policy': contentSecurityPolicy,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
} as const;

/** Vite puts every bundled file under assets/ with a content hash in its name. */
const hashedAssetsFolder = 'assets';
const immutableCaching = 'public, max-age=31536000, immutable';
const revalidateCaching = 'no-cache';

export interface StaticSiteOptions {
  /** The absolute path of the board's production build. */
  readonly rootDir: string;
}

function acceptsHtml(request: FastifyRequest): boolean {
  return request.headers.accept?.includes('text/html') ?? false;
}

function isApiPath(url: string): boolean {
  const path = url.split('?')[0] ?? '';
  return path === '/v1' || path.startsWith('/v1/');
}

/**
 * Serves the board's production build. Files are served as built; any other page request
 * gets index.html, so the board's own router handles paths such as /board. API paths and
 * requests that do not ask for HTML keep the server's problem response for unknown routes.
 */
export async function registerStaticSite(
  app: FastifyInstance,
  options: StaticSiteOptions,
): Promise<void> {
  const { rootDir } = options;
  try {
    await access(join(rootDir, 'index.html'));
  } catch (error) {
    throw new Error(
      'CREWBOARD_WEB_ROOT has no index.html. Build the board first: pnpm --filter @crewboard/web build.',
      { cause: error },
    );
  }

  // Registered in its own context, so the catch-all route below stays local to the site.
  await app.register(async (site) => {
    await site.register(fastifyStatic, {
      root: rootDir,
      // One route per file found at startup: the build never changes while the server runs.
      wildcard: false,
      index: false,
      cacheControl: false,
      setHeaders: (reply, filePath) => {
        const isHashed = relative(rootDir, filePath).startsWith(`${hashedAssetsFolder}${sep}`);
        reply.header('cache-control', isHashed ? immutableCaching : revalidateCaching);
        reply.headers(staticSiteHeaders);
      },
    });

    site.get('/*', { schema: { hide: true } }, (request, reply) => {
      if (!acceptsHtml(request) || isApiPath(request.url)) {
        reply.callNotFound();
        return reply;
      }
      return reply.sendFile('index.html');
    });
  });
}
