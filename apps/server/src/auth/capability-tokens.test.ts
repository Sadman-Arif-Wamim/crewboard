import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { parseFencingToken, type RunCapability } from '@crewboard/domain';
import { OrgId, ProjectId, RunId, StageJobId, TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { decodeJwt, decodeProtectedHeader, SignJWT, UnsecuredJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { createCapabilityTokens } from './capability-tokens.ts';

const startEpochMs = 1_800_000_000_000;

// Made anew on every run: no key is ever committed, not even a fake one.
const { privateKey } = generateKeyPairSync('ed25519');

function aSetup() {
  const clock = createManualClock({ startEpochMs });
  const ids = createSeededIdGenerator(clock, createSeededRandom(31));
  const fencingToken = parseFencingToken(3);
  if (!fencingToken.ok) {
    throw new Error('Expected a valid fencing token.');
  }
  const capability: RunCapability = {
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    ticketId: TicketId.generate(ids),
    runId: RunId.generate(ids),
    jobId: StageJobId.generate(ids),
    fencingToken: fencingToken.value,
    tools: ['get_ticket', 'post_progress'],
    expiresAtEpochMs: startEpochMs + 60_000,
  };
  return { clock, capability, tokens: createCapabilityTokens({ privateKey, clock }) };
}

const refused = { ok: false, error: { code: 'InvalidCapability' } };

describe('createCapabilityTokens', () => {
  it('verifies what it signed, carrying every claim', async () => {
    const { tokens, capability } = aSetup();
    const token = await tokens.sign(capability);
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'EdDSA', typ: 'crewboard-run+jwt' });
    expect(decodeJwt(token)).toEqual({
      iss: 'crewboard',
      aud: 'crewboard-agent-tools',
      iat: startEpochMs / 1_000,
      exp: startEpochMs / 1_000 + 60,
      org_id: capability.orgId,
      project_id: capability.projectId,
      ticket_id: capability.ticketId,
      run_id: capability.runId,
      job_id: capability.jobId,
      fencing_token: 3,
      tools: ['get_ticket', 'post_progress'],
    });
    expect(await tokens.verify(token)).toEqual({ ok: true, value: capability });
  });

  it('still answers whose an expired token was, for the policy to refuse', async () => {
    const { tokens, capability, clock } = aSetup();
    const token = await tokens.sign(capability);
    clock.advanceMs(60_000);
    expect(await tokens.verify(token)).toEqual({ ok: true, value: capability });
  });

  it('refuses an expired token that was changed or made for something else', async () => {
    const { tokens, capability, clock } = aSetup();
    const token = await tokens.sign(capability);
    const claims = decodeJwt(token);
    const other = createCapabilityTokens({
      privateKey: generateKeyPairSync('ed25519').privateKey,
      clock,
    });
    const sign = (payload: object, typ: string) =>
      new SignJWT({ ...payload }).setProtectedHeader({ alg: 'EdDSA', typ }).sign(privateKey);
    const forged = [
      await other.sign(capability),
      await sign(claims, 'JWT'),
      await sign({ ...claims, aud: 'something-else' }, 'crewboard-run+jwt'),
      await sign({ ...claims, iss: 'someone-else' }, 'crewboard-run+jwt'),
      await sign({ ...claims, ticket_id: 'not-an-id' }, 'crewboard-run+jwt'),
    ];
    clock.advanceMs(60_000);
    for (const presented of forged) {
      expect(await tokens.verify(presented)).toMatchObject(refused);
    }
  });

  it('refuses a token that was changed, signed with another key or not signed', async () => {
    const { tokens, capability, clock } = aSetup();
    const token = await tokens.sign(capability);
    const [header = '', , signature = ''] = token.split('.');
    const widened = Buffer.from(
      JSON.stringify({ ...decodeJwt(token), tools: ['request_review'] }),
    ).toString('base64url');
    const other = createCapabilityTokens({
      privateKey: generateKeyPairSync('ed25519').privateKey,
      clock,
    });
    for (const forged of [
      `${header}.${widened}.${signature}`,
      await other.sign(capability),
      new UnsecuredJWT(decodeJwt(token)).encode(),
      'not-a-token',
      '',
    ]) {
      expect(await tokens.verify(forged)).toMatchObject(refused);
    }
  });

  it('refuses a token it signed for something else, or with a claim that does not parse', async () => {
    const { tokens, capability } = aSetup();
    const claims = decodeJwt(await tokens.sign(capability));
    const sign = (payload: object, typ: string, key: KeyObject = privateKey) =>
      new SignJWT({ ...payload }).setProtectedHeader({ alg: 'EdDSA', typ }).sign(key);
    expect((await tokens.verify(await sign(claims, 'crewboard-run+jwt'))).ok).toBe(true);
    for (const [payload, typ] of [
      [claims, 'JWT'],
      [{ ...claims, aud: 'something-else' }, 'crewboard-run+jwt'],
      [{ ...claims, iss: 'someone-else' }, 'crewboard-run+jwt'],
      [{ ...claims, exp: undefined }, 'crewboard-run+jwt'],
      [{ ...claims, ticket_id: 'not-an-id' }, 'crewboard-run+jwt'],
      [{ ...claims, fencing_token: -1 }, 'crewboard-run+jwt'],
      [{ ...claims, tools: ['delete_everything'] }, 'crewboard-run+jwt'],
    ] as const) {
      expect(await tokens.verify(await sign(payload, typ))).toMatchObject(refused);
    }
  });
});
