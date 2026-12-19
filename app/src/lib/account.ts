/**
 * The reader's account, created silently on first launch so nobody has to understand keys to start. The backup code
 * holds the Nostr secret key and the post-quantum seed; the key binding can always be made again from them.
 */
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { nsecEncode } from 'nostr-tools/nip19';
import {parseAccountBackup} from '@core/accountBackup.ts';
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { leafIdentity, type Device, type LeafDevice } from '@core/leaf.ts';
import { createPqBinding, generatePqKeys, type PqKeys } from '@core/pq.ts';
import { walletState } from '@core/walletkey.ts';
import { load, loadText, markUsed, removeAll, save } from './storage.ts';

export interface Account {
  nostrKey: Uint8Array;
  pubkey: string;
  pq: PqKeys;
  /** The post-quantum seed, hex as stored, for the backup code. */
  pqSeed: string;
  binding: Event;
}

interface Stored {
  nostrKey: string;
  pqSeed: string;
  binding: Event;
}

function build(stored: Stored): Account {
  const nostrKey = hexToBytes(stored.nostrKey);
  return { nostrKey, pubkey: getPublicKey(nostrKey), pq: generatePqKeys(hexToBytes(stored.pqSeed)), pqSeed: stored.pqSeed, binding: stored.binding };
}

function create(nostrKey: Uint8Array, pqSeed: Uint8Array = randomBytes(32)): Stored {
  return { nostrKey: bytesToHex(nostrKey), pqSeed: bytesToHex(pqSeed), binding: createPqBinding(nostrKey, generatePqKeys(pqSeed)) };
}

export function loadOrCreateAccount(): { account: Account; isNew: boolean } {
  const stored = load<Stored | null>('account', null);
  if (stored) {
    const account = build(stored);
    // Accounts older than the flag, and any restored or signed in since, count as used.
    if (isUsed(account.pubkey)) markUsed();
    return { account, isNew: false };
  }
  const fresh = create(generateSecretKey());
  save('account', fresh);
  const account = build(fresh);
  save('autoCreated', account.pubkey);
  return { account, isNew: true };
}

/**
 * Whether this device's account may hold something of value (storage.ts `markUsed`; any value of the flag counts).
 * Only an account this device created silently, with nothing done since, is unused; one restored, signed in or older
 * than the flag is used.
 */
export function isUsed(pubkey: string): boolean {
  return loadText('used') !== null || load<string | null>('autoCreated', null) !== pubkey;
}

/** The account's backup code, from the keys in memory. The click that shows it marks the account used (You.tsx). */
export function backupCode(account: Pick<Account, 'nostrKey' | 'pqSeed'>): string {
  return `fairground:${nsecEncode(account.nostrKey)}:${account.pqSeed}`;
}

/** The `/leaf/` page's second confirmation: the code of the account it shows, only while storage holds exactly it. */
function storedBackupCode(account: { pubkey: string; pqSeed: string }): string | undefined {
  const stored = readStored();
  if (typeof stored !== 'object' || stored?.pqSeed !== account.pqSeed) return undefined;
  const nostrKey = hexToBytes(stored.nostrKey);
  try {
    return getPublicKey(nostrKey) === account.pubkey ? backupCode({ nostrKey, pqSeed: stored.pqSeed }) : undefined;
  } catch {
    return undefined;
  } finally {
    nostrKey.fill(0);
  }
}

/** Accepts a Fairground backup code, or a bare `nsec` from another Nostr app (which gets a new post-quantum key). */
export function restoreAccount(code: string): Account {
  const {nostrKey,pqSeed}=parseAccountBackup(code);
  const stored = create(nostrKey,pqSeed);
  save('account', stored);
  return build(stored);
}

const HEX64 = /^[0-9a-f]{64}$/;

/** The stored account, read from its raw text: null when there is none, 'unreadable' when it is there but broken. */
function readStored(): Stored | null | 'unreadable' {
  const raw = loadText('account');
  if (raw === null) return null;
  try {
    const stored = JSON.parse(raw ?? '') as Partial<Stored> | null;
    const hex = (value: unknown) => typeof value === 'string' && HEX64.test(value);
    if (stored && hex(stored.nostrKey) && hex(stored.pqSeed)) return stored as Stored;
  } catch {
    // Not JSON: unreadable.
  }
  return 'unreadable';
}

/** This device as the `/leaf/` page sees it, read from storage each time. Data it can't read is never "no account". */
function readDevice(): Device {
  // `session` is where vaultSync.ts keeps a username sign-in; any value there counts.
  const vault = loadText('session') !== null;
  const stored = readStored();
  if (stored === null) return { account: 'none', used: false, vault };
  if (stored !== 'unreadable') {
    const nostrKey = hexToBytes(stored.nostrKey);
    try {
      const account = { ...leafIdentity(nostrKey), pqSeed: stored.pqSeed };
      return { account, used: isUsed(account.pubkey), vault };
    } catch {
      // Not a valid secp256k1 key: unreadable.
    } finally {
      nostrKey.fill(0);
    }
  }
  return { account: 'unreadable', used: true, vault };
}

const readBalance = (address: string) =>
  walletState(address, undefined, (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }));

/** This device's side of the `/leaf/` page (`startLeafReceiver`, src/leaf.ts). */
export function leafDevice(balance = readBalance): LeafDevice {
  return { read: readDevice, store: storeLeafAccount, wipe: () => removeAll(['account']), markUsed, backupCode: storedBackupCode, balance };
}

/** Stores keys handed over by the Evolve account page, as `restoreAccount` does. True when they read back intact. */
function storeLeafAccount(nostrKey: Uint8Array, pqSeed: Uint8Array): boolean {
  const stored = create(nostrKey, pqSeed);
  save('account', stored);
  markUsed();
  const back = readStored();
  return typeof back === 'object' && back?.nostrKey === stored.nostrKey && back.pqSeed === stored.pqSeed;
}
