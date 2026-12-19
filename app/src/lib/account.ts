/**
 * The reader's account, created silently on first launch so nobody has to understand keys to start. The backup code
 * holds the Nostr secret key and the post-quantum seed; the key binding can always be made again from them.
 */
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { nsecEncode } from 'nostr-tools/nip19';
import {parseAccountBackup} from '@core/accountBackup.ts';
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { createPqBinding, generatePqKeys, type PqKeys } from '@core/pq.ts';
import { load, markUsed, save } from './storage.ts';

export interface Account {
  nostrKey: Uint8Array;
  pubkey: string;
  pq: PqKeys;
  binding: Event;
}

interface Stored {
  nostrKey: string;
  pqSeed: string;
  binding: Event;
}

function build(stored: Stored): Account {
  const nostrKey = hexToBytes(stored.nostrKey);
  return { nostrKey, pubkey: getPublicKey(nostrKey), pq: generatePqKeys(hexToBytes(stored.pqSeed)), binding: stored.binding };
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
  return load<unknown>('used', null) !== null || load<string | null>('autoCreated', null) !== pubkey;
}

export function backupCode(account: Account): string {
  markUsed();
  const stored = load<Stored | null>('account', null);
  return `fairground:${nsecEncode(account.nostrKey)}:${stored?.pqSeed ?? ''}`;
}

/** Accepts a Fairground backup code, or a bare `nsec` from another Nostr app (which gets a new post-quantum key). */
export function restoreAccount(code: string): Account {
  const {nostrKey,pqSeed}=parseAccountBackup(code);
  const stored = create(nostrKey,pqSeed);
  save('account', stored);
  return build(stored);
}

/** The account this device holds, for the `/leaf/` page to compare; undefined when it holds none. */
export function storedAccount(): { nostrKey: Uint8Array; pqSeed: string } | undefined {
  const stored = load<Stored | null>('account', null);
  return stored ? { nostrKey: hexToBytes(stored.nostrKey), pqSeed: stored.pqSeed } : undefined;
}

/** Stores keys handed over by the Evolve account page, as `restoreAccount` does. True when they read back intact. */
export function storeLeafAccount(nostrKey: Uint8Array, pqSeed: Uint8Array): boolean {
  const stored = create(nostrKey, pqSeed);
  save('account', stored);
  markUsed();
  const back = load<Stored | null>('account', null);
  return back?.nostrKey === stored.nostrKey && back.pqSeed === stored.pqSeed;
}
