import type { OrganizationMembership, Person } from '@crewboard/app';
import { z } from 'zod';

// Request and response bodies of the sign-in endpoints. Field names are snake case, like the
// rest of the API; the WebAuthn objects inside keep the W3C names browsers produce and expect.

const base64url = z
  .string()
  .max(16_384)
  .regex(/^[A-Za-z0-9_-]*$/, 'Expected base64url.');

/** What `PublicKeyCredential.toJSON()` returns after `navigator.credentials.create()`. */
export const registrationResponseSchema = z
  .object({
    id: base64url,
    rawId: base64url,
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: base64url,
      attestationObject: base64url,
      authenticatorData: base64url.optional(),
      transports: z.array(z.string().max(32)).max(16).optional(),
      publicKeyAlgorithm: z.number().int().optional(),
      publicKey: base64url.optional(),
    }),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
    clientExtensionResults: z.looseObject({
      credProps: z.looseObject({ rk: z.boolean().optional() }).optional(),
    }),
  })
  .describe('The new credential, as PublicKeyCredential.toJSON() returns it.');

/** What `PublicKeyCredential.toJSON()` returns after `navigator.credentials.get()`. */
export const authenticationResponseSchema = z
  .object({
    id: base64url,
    rawId: base64url,
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: base64url,
      authenticatorData: base64url,
      signature: base64url,
      userHandle: base64url.optional(),
    }),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
    clientExtensionResults: z.looseObject({}),
  })
  .describe('The assertion, as PublicKeyCredential.toJSON() returns it.');

export type RegistrationResponseBody = z.output<typeof registrationResponseSchema>;
export type AuthenticationResponseBody = z.output<typeof authenticationResponseSchema>;

export const challengeIdSchema = z
  .string()
  .describe('The challenge_id the options request returned.');

/** The options for `navigator.credentials.create()` or `.get()`, with the challenge to complete. */
export const ceremonyOptionsSchema = z.object({
  challenge_id: z.string(),
  public_key: z
    .record(z.string(), z.unknown())
    .describe(
      'Pass to PublicKeyCredential.parseCreationOptionsFromJSON() or parseRequestOptionsFromJSON().',
    ),
});

export const personSchema = z.object({ id: z.string(), display_name: z.string() });

export function personBody(person: Person): z.output<typeof personSchema> {
  return { id: person.id, display_name: person.displayName };
}

export const membershipSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(['admin', 'member']),
});

export function membershipBody(
  membership: OrganizationMembership,
): z.output<typeof membershipSchema> {
  return { id: membership.orgId, name: membership.name, role: membership.role };
}

export const passkeySchema = z.object({
  id: z.string(),
  created_at: z.string().describe('ISO 8601, in UTC.'),
  last_used_at: z.string().nullable().describe('ISO 8601, in UTC; null until first used.'),
  transports: z.array(z.string()),
});
