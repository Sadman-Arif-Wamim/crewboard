export type OrganizationRole = 'admin' | 'member';

export interface Organization {
  readonly id: string;
  readonly name: string;
  readonly role: OrganizationRole;
}

export type OrganizationChoice =
  { readonly kind: 'chosen'; readonly organization: Organization } | { readonly kind: 'choose' };

/**
 * The organization the board acts for. A remembered choice counts only while the person still
 * belongs to it; someone in exactly one organization never has to choose.
 */
export function chooseOrganization(
  organizations: readonly Organization[],
  rememberedId: string | undefined,
): OrganizationChoice {
  const remembered = organizations.find((organization) => organization.id === rememberedId);
  if (remembered !== undefined) {
    return { kind: 'chosen', organization: remembered };
  }
  const [only, ...others] = organizations;
  return only !== undefined && others.length === 0
    ? { kind: 'chosen', organization: only }
    : { kind: 'choose' };
}

const roleLabels = { admin: 'Admin', member: 'Member' } as const satisfies Record<
  OrganizationRole,
  string
>;

/** Whether to offer approving and revoking runners; the server enforces it (ADR 0041). */
export function canManageRunners(organization: Organization): boolean {
  return organization.role === 'admin';
}

/** Whether to offer changing roles and removing people; the server enforces it (ADR 0059). */
export function canManageMembers(organization: Organization): boolean {
  return organization.role === 'admin';
}

export function roleLabel(role: OrganizationRole): string {
  return roleLabels[role];
}

/** Up to two letters for an avatar: the first letters of the first and last words. */
export function initialsOf(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  const first = words[0];
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  return [first, last]
    .map((word) => (word === undefined ? '' : (Array.from(word)[0] ?? '')))
    .join('')
    .toLocaleUpperCase();
}

const tones = ['info', 'ok', 'acc', 'warn'] as const;
export type Tone = (typeof tones)[number];

/** A decorative colour per organization, by its position in the person's list. */
export function organizationTone(organizations: readonly Organization[], id: string): Tone {
  const index = Math.max(
    0,
    organizations.findIndex((organization) => organization.id === id),
  );
  return tones[index % tones.length] ?? 'info';
}
