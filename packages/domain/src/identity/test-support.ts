// Builders for this module's tests. Every person and credential here is an invented example.
import { UserId, type IdGenerator } from '@crewboard/kernel';
import { parseDisplayName, type DisplayName } from './names.ts';
import type { RegisteredCredential } from './passkey.ts';

export function aUserId(deps: { readonly ids: IdGenerator }): UserId {
  return UserId.generate(deps.ids);
}

export function aDisplayName(name = 'Example Person'): DisplayName {
  const parsed = parseDisplayName(name);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

export function aCredential(fill = 1): RegisteredCredential {
  return {
    credentialId: new Uint8Array(16).fill(fill),
    publicKey: new Uint8Array(77).fill(fill),
    signCount: 0,
    transports: ['internal'],
  };
}
