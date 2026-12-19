/** `src/vault.ts` with cheap key stretching that never yields to timers, for tests of the app's vault sync. */
import { deriveCredentials as derive, type KdfParams } from '../../src/vault.ts';

export * from '../../src/vault.ts';

export const deriveCredentials = (username: string, password: string, _kdf?: KdfParams, onProgress?: (fraction: number) => void) =>
  derive(username, password, { m: 64, t: 1, p: 1, asyncTick: 60_000 } as KdfParams, onProgress);
