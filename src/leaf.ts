/**
 * Fairground's side of the Evolve account page's leaf handoff (Evolve account spec 3.2): which messages the `/leaf/`
 * page accepts, and what it does when this device already holds another account (the conflict rule). Pure; the page
 * itself (`app/src/leaf.tsx`) does the window messaging and the storage.
 *
 * Inert until the account page exists: a message counts only from ACCOUNT_ORIGIN, sent by the window that opened the
 * page, and nothing in the app links to `/leaf/`.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { npubEncode } from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import { encodeAddress } from './rails/algorand.ts';
import { walletSeed, type WalletState } from './walletkey.ts';

/** The only origin the receiver listens to. Compiled in; never read from a URL, storage or a message. */
export const ACCOUNT_ORIGIN = 'https://account.evolvetech.dev';
export const LEAF_APP = 'fairground';

/**
 * The account page origin a development build listens to: a loopback origin named for local end-to-end tests, or else
 * ACCOUNT_ORIGIN. `leaf.tsx` calls this only when `import.meta.env.DEV`, which is fixed when the app is built, so a
 * release build listens to ACCOUNT_ORIGIN alone.
 */
export function accountOrigin(dev?: string): string {
  return typeof dev === 'string' && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[1-9][0-9]{0,4})?$/.test(dev) ? dev : ACCOUNT_ORIGIN;
}

/** secp256k1's group order: a Nostr key is a scalar from 1 to n - 1. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export interface LeafRequest {
  /** Random per handoff; echoed in the result. */
  id: string;
  /** `ensure` for a leaf derived from the Evolve root, `signin` for an imported one; only the reported status differs. */
  op: 'ensure' | 'signin';
  gen: number;
  nostrKey: Uint8Array;
  pqSeed: Uint8Array;
  /** Hex x-only public key of `nostrKey`, checked against the one the account page expects. */
  pubkey: string;
}

export type LeafCheck =
  | { kind: 'ignore' }
  /** Well formed, but the keys aren't the account the page expects: refused, and the page is told so. */
  | { kind: 'mismatch'; id: string; gen: number; pubkey: string }
  | { kind: 'ok'; request: LeafRequest };

const IGNORE: LeafCheck = { kind: 'ignore' };
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** A plain object with exactly these own keys. */
function exactly(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value).sort();
  return own.length === keys.length && [...keys].sort().every((k, i) => own[i] === k);
}

/**
 * Checks one `message` event for the `/leaf/` page. Anything not from `account` and the window that opened the page,
 * or not exactly a Fairground leaf message, is ignored without a reply. Every field is checked before any is used.
 */
export function checkLeafMessage(origin: string, fromOpener: boolean, data: unknown, account = ACCOUNT_ORIGIN): LeafCheck {
  if (origin !== account || !fromOpener) return IGNORE;
  if (!exactly(data, ['type', 'v', 'id', 'app', 'op', 'gen', 'secret', 'expect'])) return IGNORE;
  const { type, v, id, app, op, gen, secret, expect } = data;
  if (type !== 'evolve-leaf' || v !== 1 || app !== LEAF_APP || (op !== 'ensure' && op !== 'signin')) return IGNORE;
  if (typeof id !== 'string' || !HEX32.test(id)) return IGNORE;
  if (typeof gen !== 'number' || !Number.isInteger(gen) || gen < 0 || gen > 999) return IGNORE;
  if (!exactly(secret, ['nostr_key', 'pq_seed']) || !exactly(expect, ['pubkey'])) return IGNORE;
  const { nostr_key, pq_seed } = secret;
  if (typeof nostr_key !== 'string' || !HEX64.test(nostr_key) || typeof pq_seed !== 'string' || !HEX64.test(pq_seed)) return IGNORE;
  if (typeof expect.pubkey !== 'string' || !HEX64.test(expect.pubkey)) return IGNORE;
  const scalar = BigInt(`0x${nostr_key}`);
  if (scalar < 1n || scalar >= N) return IGNORE;
  const nostrKey = hexToBytes(nostr_key);
  const pubkey = getPublicKey(nostrKey);
  if (pubkey !== expect.pubkey) {
    nostrKey.fill(0);
    return { kind: 'mismatch', id, gen, pubkey: expect.pubkey };
  }
  return { kind: 'ok', request: { id, op, gen, nostrKey, pqSeed: hexToBytes(pq_seed), pubkey } };
}

export interface LeafIdentity {
  pubkey: string;
  npub: string;
  /** The account's built-in Algorand wallet (walletkey.ts). */
  wallet: string;
}

/** What the page shows for a key: never the key itself. */
export function leafIdentity(nostrKey: Uint8Array): LeafIdentity {
  const pubkey = getPublicKey(nostrKey);
  const seed = walletSeed(nostrKey);
  try {
    return { pubkey, npub: npubEncode(pubkey), wallet: encodeAddress(ed25519.getPublicKey(seed)) };
  } finally {
    seed.fill(0);
  }
}

export interface LocalAccount {
  /** The account this device holds now, its post-quantum seed in hex as stored; undefined when it holds none. */
  account?: { pubkey: string; pqSeed: string };
  /** It showed its backup code, was saved to the vault, published or saw wallet activity (account.ts `isUsed`). */
  used: boolean;
  /** Signed in with a username: the vault's next backup would replace the account in it with the new keys. */
  vault: boolean;
  /** Its wallet as read just now; undefined until read, or when no node answered. */
  wallet?: Pick<WalletState, 'algo'>;
}

/**
 * - `store`: no account here; store the keys.
 * - `same`: this device already holds exactly this account; nothing to change.
 * - `replace`: an account this device made silently and never used, with a wallet seen empty: replaced after the
 *   confirm click.
 * - `keep`: a used account, or one whose wallet can't be shown to be empty: kept unless the user chooses to replace
 *   it and confirms a second time.
 * - `vault`: signed in with a username here; replacing would also replace the account in that vault, so it is kept.
 * - `pq`: the same Nostr key with another post-quantum key; storing would publish a second, competing key binding.
 */
export type Conflict = 'store' | 'same' | 'replace' | 'keep' | 'vault' | 'pq';

/** The conflict rule: an unused account may be replaced, a used one is kept by default. */
export function conflict(local: LocalAccount, incoming: { pubkey: string; pqSeed: Uint8Array }): Conflict {
  if (local.account?.pubkey === incoming.pubkey) return local.account.pqSeed === bytesToHex(incoming.pqSeed) ? 'same' : 'pq';
  if (local.vault) return 'vault';
  if (!local.account) return 'store';
  // An account on the chain holds at least 0.1 ALGO, so none at all means the wallet was never funded.
  return !local.used && local.wallet?.algo === 0n ? 'replace' : 'keep';
}
