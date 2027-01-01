import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncGeneratedFile } from './openapi-cli.ts';
import { buildOpenApiDocument, serializeOpenApiDocument } from './openapi-document.ts';

describe('buildOpenApiDocument', () => {
  it('describes every public route and leaves out the description itself', async () => {
    // Safe: @fastify/swagger always returns an OpenAPI document, which has a paths object.
    const document = (await buildOpenApiDocument()) as { paths: Record<string, unknown> };

    expect(Object.keys(document.paths).sort()).toEqual([
      '/healthz',
      '/readyz',
      '/v1/auth/sign-in',
      '/v1/auth/sign-in/options',
      '/v1/auth/sign-out',
      '/v1/auth/sign-up',
      '/v1/auth/sign-up/invite',
      '/v1/auth/sign-up/options',
      '/v1/invite/accept',
      '/v1/invite/lookup',
      '/v1/me',
      '/v1/me/passkeys',
      '/v1/me/passkeys/options',
      '/v1/me/passkeys/{passkey_id}',
      '/v1/orgs/{org_id}/agent-profile',
      '/v1/orgs/{org_id}/events/stream',
      '/v1/orgs/{org_id}/former-members',
      '/v1/orgs/{org_id}/invites',
      '/v1/orgs/{org_id}/invites/{invite_id}',
      '/v1/orgs/{org_id}/members',
      '/v1/orgs/{org_id}/members/{user_id}',
      '/v1/orgs/{org_id}/members/{user_id}/role',
      '/v1/orgs/{org_id}/projects',
      '/v1/orgs/{org_id}/projects/{project_id}/briefs',
      '/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}',
      '/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/approve',
      '/v1/orgs/{org_id}/projects/{project_id}/briefs/{brief_id}/reject',
      '/v1/orgs/{org_id}/projects/{project_id}/bundle',
      '/v1/orgs/{org_id}/projects/{project_id}/imports/bundle',
      '/v1/orgs/{org_id}/projects/{project_id}/imports/url',
      '/v1/orgs/{org_id}/projects/{project_id}/summary',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/blockers/{blocker_id}',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/events',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/labels/{label}',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/ready',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/review',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/approve',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/diff',
      '/v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/reviews/{review_id}/request-changes',
      '/v1/orgs/{org_id}/runner-pairings',
      '/v1/orgs/{org_id}/runner-pairings/{pairing_id}/approve',
      '/v1/orgs/{org_id}/runner-pairings/{pairing_id}/claim',
      '/v1/orgs/{org_id}/runners',
      '/v1/orgs/{org_id}/runners/me',
      '/v1/orgs/{org_id}/runners/{runner_id}',
      '/v1/orgs/{org_id}/runs/{run_id}',
      '/v1/orgs/{org_id}/runs/{run_id}/bundle',
      '/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress',
      '/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress/stream',
      '/v1/orgs/{org_id}/stage-jobs/claim',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/branch',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/brief',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/capability-token',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/complete',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/progress',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/release',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/renew',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/repository',
      '/v1/orgs/{org_id}/stage-jobs/{job_id}/ticket',
      '/v1/seeds',
    ]);
  });

  it('marks a body a request may leave out as optional, and any other as required', async () => {
    // Safe: @fastify/swagger always returns an OpenAPI document with these two routes.
    const { paths } = (await buildOpenApiDocument()) as {
      paths: Record<string, { post?: { requestBody?: unknown }; put?: { requestBody?: unknown } }>;
    };
    expect(paths['/v1/orgs/{org_id}/stage-jobs/claim']?.post?.requestBody).toMatchObject({
      required: false,
      content: { 'application/json': { schema: { type: 'object' } } },
    });
    expect(paths['/v1/orgs/{org_id}/agent-profile']?.put?.requestBody).toMatchObject({
      required: true,
    });
  });

  it('serializes to the same bytes every time, ending in a newline', async () => {
    const first = serializeOpenApiDocument(await buildOpenApiDocument());
    const second = serializeOpenApiDocument(await buildOpenApiDocument());

    expect(first).toBe(second);
    expect(first.endsWith('}\n')).toBe(true);
  });
});

describe('syncGeneratedFile', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crewboard-openapi-'));
    path = join(dir, 'openapi.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes a missing file', async () => {
    expect(await syncGeneratedFile({ path, content: '{}\n', check: false })).toBe('written');
    expect(await readFile(path, 'utf8')).toBe('{}\n');
  });

  it('reports a file that already holds the content as unchanged', async () => {
    await writeFile(path, '{}\n');
    expect(await syncGeneratedFile({ path, content: '{}\n', check: true })).toBe('unchanged');
  });

  it('reports a stale file in check mode without touching it', async () => {
    await writeFile(path, '{"old":true}\n');
    expect(await syncGeneratedFile({ path, content: '{}\n', check: true })).toBe('stale');
    expect(await readFile(path, 'utf8')).toBe('{"old":true}\n');
  });
});
