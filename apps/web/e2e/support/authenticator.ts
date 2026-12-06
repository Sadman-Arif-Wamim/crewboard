import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { CDPSession, Page } from '@playwright/test';

/**
 * A virtual authenticator from Chrome's DevTools protocol: throwaway keys, no real device or
 * biometric. Like a platform authenticator, it keeps discoverable passkeys and verifies the
 * user, which crewboard requires.
 */
export interface VirtualAuthenticator {
  readonly session: CDPSession;
  readonly authenticatorId: string;
}

export async function addVirtualAuthenticator(page: Page): Promise<VirtualAuthenticator> {
  const session = await page.context().newCDPSession(page);
  await session.send('WebAuthn.enable');
  const { authenticatorId } = await session.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { session, authenticatorId };
}

/** Saves a passkey for localhost in the authenticator, as if made at an earlier sign-up. */
export async function addSavedPasskey(authenticator: VirtualAuthenticator): Promise<string> {
  const credentialId = randomBytes(16);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  await authenticator.session.send('WebAuthn.addCredential', {
    authenticatorId: authenticator.authenticatorId,
    credential: {
      credentialId: credentialId.toString('base64'),
      isResidentCredential: true,
      rpId: 'localhost',
      privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      userHandle: randomBytes(16).toString('base64'),
      signCount: 0,
    },
  });
  return credentialId.toString('base64url');
}

/** Whether a passkey is still in the authenticator: removed keys stay gone. */
export async function savedPasskeyCount(authenticator: VirtualAuthenticator): Promise<number> {
  const { credentials } = await authenticator.session.send('WebAuthn.getCredentials', {
    authenticatorId: authenticator.authenticatorId,
  });
  return credentials.length;
}
