/** Stands in for `app/src/lib/passkey.ts`: counts passkeys made, and lets a test act while the prompt is open. */
import { randomBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';

export const passkeys = { made: 0, whilePrompting: undefined as (() => Promise<void>) | undefined };

export async function createPasskey(_username: string): Promise<{ credentialId: string; prfSalt: string; secret: Uint8Array }> {
  passkeys.made++;
  await passkeys.whilePrompting?.();
  return { credentialId: 'test-passkey', prfSalt: base64.encode(randomBytes(32)), secret: randomBytes(32) };
}

export async function passkeySecret(_credentialId: string, _prfSalt: string): Promise<Uint8Array> {
  throw new Error('no passkey in tests');
}
