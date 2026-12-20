import { describe, expect, it } from 'vitest';
import {
  chooseOrganization,
  initialsOf,
  organizationTone,
  roleLabel,
  canManageRunners,
  type Organization,
} from './organization.ts';

function anOrganization(overrides: Partial<Organization> = {}): Organization {
  return { id: 'org-example', name: 'Example Org', role: 'admin', ...overrides };
}

describe('chooseOrganization', () => {
  const example = anOrganization({ id: 'org-1', name: 'Example Org' });
  const demo = anOrganization({ id: 'org-2', name: 'Demo Labs', role: 'member' });

  it('chooses the only organization without asking', () => {
    expect(chooseOrganization([example], undefined)).toEqual({
      kind: 'chosen',
      organization: example,
    });
  });

  it('keeps a remembered organization the person still belongs to', () => {
    expect(chooseOrganization([example, demo], 'org-2')).toEqual({
      kind: 'chosen',
      organization: demo,
    });
  });

  it('asks again when the remembered organization is no longer theirs', () => {
    expect(chooseOrganization([example, demo], 'org-gone')).toEqual({ kind: 'choose' });
  });

  it('asks when there are several and none is remembered', () => {
    expect(chooseOrganization([example, demo], undefined)).toEqual({ kind: 'choose' });
  });

  it('asks when the person belongs to none', () => {
    expect(chooseOrganization([], undefined)).toEqual({ kind: 'choose' });
  });
});

describe('initialsOf', () => {
  it.each([
    ['Ada Example', 'AE'],
    ['ada  middle  example', 'AE'],
    ['Ada', 'A'],
    ['  ', ''],
    ['Émile Zola', 'ÉZ'],
  ])('turns %j into %j', (name, initials) => {
    expect(initialsOf(name)).toBe(initials);
  });
});

describe('labels and tones', () => {
  it('names each role', () => {
    expect(roleLabel('admin')).toBe('Admin');
    expect(roleLabel('admin')).toBe('Admin');
    expect(roleLabel('member')).toBe('Member');
  });

  it('gives organizations tones by position, cycling', () => {
    const organizations = ['a', 'b', 'c', 'd', 'e'].map((id) => anOrganization({ id }));
    expect(organizations.map(({ id }) => organizationTone(organizations, id))).toEqual([
      'info',
      'ok',
      'acc',
      'warn',
      'info',
    ]);
    expect(organizationTone(organizations, 'unknown')).toBe('info');
  });
});

describe('canManageRunners', () => {
  it('offers runner actions to admins only', () => {
    const role = (name: 'admin' | 'member') =>
      canManageRunners({ id: 'org-example', name: 'Example Org', role: name });
    expect([role('admin'), role('member')]).toEqual([true, false]);
  });
});
