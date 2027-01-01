import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { OrgId } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import { issueChallenge } from './challenge.ts';
import { parseOrganizationName } from './names.ts';
import { decideSignUp, newAccount } from './sign-up.ts';
import { aCredential, aDisplayName, aUserId } from './test-support.ts';

function someDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(1);
  return { clock, ids: createSeededIdGenerator(clock, random), random };
}

function aSignUp(organizationName?: string) {
  const deps = someDeps();
  const userId = aUserId(deps);
  const ceremony = { kind: 'sign-up', userId, displayName: aDisplayName() } as const;
  issueChallenge(deps, ceremony);
  const name = organizationName === undefined ? undefined : parseOrganizationName(organizationName);
  if (name !== undefined && !name.ok) {
    throw new Error(name.error.message);
  }
  const credential = aCredential();
  return {
    deps,
    userId,
    credential,
    decision: decideSignUp(deps, { ceremony, organizationName: name?.value, credential }),
  };
}

describe('newAccount', () => {
  it('is the person and their first passkey, and nothing else', () => {
    const deps = someDeps();
    const ceremony = {
      kind: 'sign-up' as const,
      userId: aUserId(deps),
      displayName: aDisplayName(),
    };
    const account = newAccount(deps, { ceremony, credential: aCredential() });
    expect(Object.keys(account).toSorted()).toEqual(['passkey', 'user']);
    expect(account.user).toEqual({
      id: ceremony.userId,
      displayName: 'Example Person',
      createdAtEpochMs: deps.clock.nowEpochMs(),
    });
    expect(account.passkey).toMatchObject({ ...aCredential(), userId: ceremony.userId });
  });
});

describe('decideSignUp', () => {
  it('creates the person the challenge was issued for, with their first passkey', () => {
    const { deps, userId, credential, decision } = aSignUp();
    const now = deps.clock.nowEpochMs();
    expect(decision.user).toEqual({
      id: userId,
      displayName: 'Example Person',
      createdAtEpochMs: now,
    });
    expect(decision.passkey).toMatchObject({ ...credential, userId, createdAtEpochMs: now });
  });

  it('creates their first organization, which they own', () => {
    const { userId, decision } = aSignUp('Example Org');
    expect(OrgId.parse(decision.organization.id).ok).toBe(true);
    expect(decision.organization.name).toBe('Example Org');
    expect(decision.membership).toEqual({
      orgId: decision.organization.id,
      userId,
      role: 'admin',
    });
  });

  it('names the organization after the person when no name is given', () => {
    expect(aSignUp().decision.organization.name).toBe('Example Person');
  });

  it('records the organization and its owner as events that hold only IDs', () => {
    const { deps, userId, decision } = aSignUp();
    const orgId = decision.organization.id;
    const now = deps.clock.nowEpochMs();
    expect(decision.events).toEqual([
      {
        type: 'OrganizationCreated',
        version: 1,
        occurredAtEpochMs: now,
        payload: { orgId, createdBy: userId },
      },
      {
        type: 'MemberAdded',
        version: 1,
        occurredAtEpochMs: now,
        payload: { orgId, userId, role: 'admin' },
      },
    ]);
    expect(JSON.stringify(decision.events)).not.toContain('Example');
  });
});
