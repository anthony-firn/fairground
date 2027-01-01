/**
 * Private messages, version 2: NIP-17's seal inside a hybrid post-quantum gift wrap.
 *
 * Version 1 (NIP-17, today) wraps each message twice with NIP-44, whose keys come from secp256k1. Gift wraps sit on
 * public relays for good, so anyone who keeps a copy could open it once a quantum computer recovers the recipient's
 * key from their public key (harvest now, decrypt later). Version 2 replaces the outer NIP-44 layer with a hybrid KEM:
 * an ephemeral X25519 exchange and an ML-KEM-1024 encapsulation to the recipient's two published keys, combined
 * exactly as Evolve Health combines them (HKDF-SHA-256 over both secrets, bound to both ciphertexts, both public keys
 * and the recipient), then XChaCha20-Poly1305. Reading the seal takes breaking both X25519 and ML-KEM-1024.
 *
 * Inside, the seal is NIP-17's (the rumor NIP-44-encrypted from sender to recipient, signed by the sender) plus an
 * ML-DSA-65 signature (pq.ts), so the sender is checked post-quantum wherever their key binding resolves.
 *
 * An account's message keys come from its post-quantum seed (the one in the backup code), per epoch, so every device
 * with the backup code reads every version 2 message without another secret to carry. They are published in a key
 * event (kind 13472) signed hybrid with the account's ML-DSA key: a key whose ML-DSA signature does not verify under
 * the account's resolved binding is no key at all, so a relay cannot slip in a classical-only or foreign key.
 *
 * Version 1 stays readable forever. Whether version 2 is sent is a mode (`DmMode`), `v1` by default.
 */
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes } from '@noble/ciphers/utils.js';
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import * as nip44 from 'nostr-tools/nip44';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools/pure';
import { KIND } from './kinds.ts';
import { MLKEM, mlkemDecapsulate, mlkemEncapsulate, mlkemKeyPair, mlkemPublicKeyOk } from './mlkem.ts';
import { signHybrid, verifyHybrid, verifyPq, type KeyLookup, type PqKeys } from './pq.ts';
import { now } from './tags.ts';

/**
 * `v1`: NIP-17 only, as before version 2 existed (the default). `prefer`: version 2 to everyone with a valid key, and
 * never back to version 1 for someone whose key this device has seen. `require`: version 2 or nothing.
 * Every mode reads both versions.
 */
export type DmMode = 'v1' | 'prefer' | 'require';

export const DM_ALG = 'x25519+ml-kem-1024';
/** Marks a version 2 wrap. Not base64, so NIP-44 readers (older apps, other Nostr apps) reject it instead of misreading it. */
export const DM_PREFIX = 'fgdm:';
export const DM_VERSION = 2;
/** The highest key epoch a reader derives when looking for a key id. */
export const MAX_DM_EPOCH = 31;

const HYBRID_LABEL = 'fairground/dm/v2/hybrid-box';
const AAD_LABEL = 'fairground/dm/v2/box|';
const KEY_SALT = utf8ToBytes('fairground/dm/v2/keys');
const KEY_ID_LABEL = utf8ToBytes('fairground/dm/v2/key-id');
const ID_LEN = 16;
const NONCE_LEN = 24;
const X_LEN = 32;
/** version ‖ key id ‖ X25519 ephemeral key ‖ ML-KEM ciphertext, then the nonce and the AEAD output. */
const HEADER_LEN = 1 + ID_LEN + X_LEN + MLKEM.ciphertext;
const MIN_LEN = HEADER_LEN + NONCE_LEN + 256 + 16;
/** Far above any real message; refused before decoding so a huge event costs nothing. */
const MAX_CONTENT = 400_000;
const TWO_DAYS = 2 * 24 * 60 * 60;

export interface DmRecipient {
  /** The recipient's Nostr public key (hex). */
  pubkey: string;
  xPub: Uint8Array;
  kemPub: Uint8Array;
  id: Uint8Array;
}

export interface DmKeyPair {
  epoch: number;
  xSecret: Uint8Array;
  kemSeed: Uint8Array;
  xPub: Uint8Array;
  kemPub: Uint8Array;
  id: Uint8Array;
}

export interface DmPublicKey extends DmRecipient {
  epoch: number;
  event: Event;
}

/** An unsigned kind-14 event with its id (NIP-17). */
export type Rumor = UnsignedEvent & { id: string };

export interface Opened {
  version: 1 | 2;
  rumor: Rumor;
  /** The seal, for version 2 (its sender's ML-DSA signature is checked with `senderCheck`). */
  seal?: Event;
}

/** The sender chose not to fall back to version 1. The message was not sent. */
export class DowngradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DowngradeError';
  }
}

export function dmMode(value: unknown, fallback: DmMode): DmMode {
  return value === 'v1' || value === 'prefer' || value === 'require' ? value : fallback;
}

/** 4-byte big-endian length, then the bytes. */
function lp(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

export function dmKeyId(xPub: Uint8Array, kemPub: Uint8Array): Uint8Array {
  return sha256(concatBytes(lp(KEY_ID_LABEL), lp(xPub), lp(kemPub))).slice(0, ID_LEN);
}

/**
 * This account's message keys for `epoch`, from its post-quantum seed: never from the Nostr key, which a quantum
 * computer can recover from its public half. HKDF keeps them apart from the ML-DSA key made from the same seed.
 */
export async function deriveDmKeys(pqSeed: Uint8Array, epoch = 0): Promise<DmKeyPair> {
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_DM_EPOCH) throw new Error('Bad key epoch');
  const xSecret = hkdf(sha256, pqSeed, KEY_SALT, utf8ToBytes(`x25519|${epoch}`), 32);
  const kemSeed = hkdf(sha256, pqSeed, KEY_SALT, utf8ToBytes(`ml-kem-1024|${epoch}`), MLKEM.seed);
  const xPub = x25519.getPublicKey(xSecret);
  const { publicKey: kemPub } = await mlkemKeyPair(kemSeed);
  return { epoch, xSecret, kemSeed, xPub, kemPub, id: dmKeyId(xPub, kemPub) };
}

/** An account's message keys, derived when first needed: the current epoch, and older ones to read older messages. */
export class DmKeyring {
  private readonly keys = new Map<number, Promise<DmKeyPair>>();
  private readonly pqSeed: Uint8Array;
  epoch: number;

  constructor(pqSeed: Uint8Array, epoch = 0) {
    this.pqSeed = pqSeed;
    this.epoch = epoch;
  }

  at(epoch: number): Promise<DmKeyPair> {
    let found = this.keys.get(epoch);
    if (!found) this.keys.set(epoch, (found = deriveDmKeys(this.pqSeed, epoch)));
    return found;
  }

  current(): Promise<DmKeyPair> {
    return this.at(this.epoch);
  }

  /** The key pair with this id, looking through every epoch up to MAX_DM_EPOCH. */
  async find(id: Uint8Array): Promise<DmKeyPair | undefined> {
    for (let epoch = 0; epoch <= MAX_DM_EPOCH; epoch++) {
      const keys = await this.at(epoch);
      if (equalBytes(keys.id, id)) return keys;
    }
    return undefined;
  }
}

/** Publishes `keys` as this account's message keys, signed hybrid with its ML-DSA key. Replaceable: the newest counts. */
export function createDmKeyEvent(nostrKey: Uint8Array, pq: PqKeys, keys: DmKeyPair, created_at = now()): Event {
  const tags = [['alg', DM_ALG], ['x25519', base64.encode(keys.xPub)], ['ml-kem', base64.encode(keys.kemPub)], ['epoch', String(keys.epoch)]];
  return signHybrid({ kind: KIND.dmKey, created_at, content: '', tags }, nostrKey, pq);
}

function onlyTag(ev: Event, name: string): string | undefined {
  const found = ev.tags.filter((t) => t[0] === name);
  return found.length === 1 && typeof found[0][1] === 'string' ? found[0][1] : undefined;
}

function decoded(value: string | undefined, length: number): Uint8Array | undefined {
  try {
    const bytes = base64.decode(value ?? '');
    return bytes.length === length ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** X25519 refuses low-order points; this runs one exchange with a fixed scalar to find out before anyone seals to it. */
function usableX25519(pub: Uint8Array): boolean {
  try {
    x25519.getSharedSecret(new Uint8Array(32).fill(9), pub);
    return true;
  } catch {
    return false;
  }
}

/**
 * A message key event, if it is one: well formed, with a usable X25519 key and an ML-KEM-1024 key that passes the
 * FIPS 203 check, signed hybrid under the author's resolved ML-DSA key. No resolved key (none seen, or competing
 * bindings) means no message key.
 */
export function parseDmKey(ev: Event, pqKeyOf: KeyLookup): DmPublicKey | undefined {
  if (ev.kind !== KIND.dmKey || onlyTag(ev, 'alg') !== DM_ALG) return undefined;
  const epochText = onlyTag(ev, 'epoch') ?? '';
  const epoch = Number(epochText);
  if (!/^(0|[1-9][0-9]?)$/.test(epochText) || epoch > MAX_DM_EPOCH) return undefined;
  const xPub = decoded(onlyTag(ev, 'x25519'), X_LEN);
  const kemPub = decoded(onlyTag(ev, 'ml-kem'), MLKEM.publicKey);
  if (!xPub || !kemPub || !mlkemPublicKeyOk(kemPub) || !usableX25519(xPub)) return undefined;
  const signer = pqKeyOf(ev.pubkey);
  if (!signer || !verifyHybrid(ev, signer)) return undefined;
  return { pubkey: ev.pubkey, epoch, xPub, kemPub, id: dmKeyId(xPub, kemPub), event: ev };
}

/** An author's message key: the highest epoch among valid key events, then the newest. */
export function resolveDmKey(events: Event[], author: string, pqKeyOf: KeyLookup): DmPublicKey | undefined {
  return events
    .filter((e) => e.pubkey === author)
    .map((e) => parseDmKey(e, pqKeyOf))
    .filter((k): k is DmPublicKey => k !== undefined)
    .sort((a, b) => b.epoch - a.epoch || b.event.created_at - a.event.created_at)[0];
}

/**
 * Which version to send. `pinnedEpoch` is the highest key epoch this device has seen for the recipient: once seen, a
 * missing key (or an older one, which a relay could replay) is refused rather than silently sent as version 1.
 */
export function chooseVersion(mode: DmMode, key: DmPublicKey | undefined, pinnedEpoch?: number): 1 | 2 {
  if (mode === 'v1') return 1;
  if (key && (pinnedEpoch === undefined || key.epoch >= pinnedEpoch)) return 2;
  if (pinnedEpoch !== undefined) throw new DowngradeError('Not sent. Their post-quantum message key could not be found. Try again later.');
  if (mode === 'require') throw new DowngradeError('Not sent. This person can\'t receive post-quantum messages yet.');
  return 1;
}

/**
 * The key that seals a version 2 message, the same combiner as Evolve Health's `hybridKey` (as in X-Wing):
 * T = SHA-256(lp(context) ‖ lp(ctM) ‖ lp(epk) ‖ lp(pkM) ‖ lp(pkX)) and
 * K = HKDF-SHA-256(IKM = ssM ‖ ssX, salt = 32 zero bytes, info = label ‖ T, 32 bytes).
 * Changing, removing or swapping either half changes the key. The inputs' secrets are wiped. Exported for the tests.
 */
export function hybridKey(ssM: Uint8Array, ssX: Uint8Array, ctM: Uint8Array, epk: Uint8Array, pkM: Uint8Array, pkX: Uint8Array, context: string): Uint8Array {
  if (ssX.every((b) => b === 0)) throw new Error('Could not decrypt'); // a low-order X25519 point
  const ikm = concatBytes(ssM, ssX);
  ssM.fill(0);
  ssX.fill(0);
  const transcript = sha256(concatBytes(lp(utf8ToBytes(context)), lp(ctM), lp(epk), lp(pkM), lp(pkX)));
  const key = hkdf(sha256, ikm, new Uint8Array(32), concatBytes(utf8ToBytes(HYBRID_LABEL), transcript), 32);
  ikm.fill(0);
  return key;
}

/** Size buckets, so a relay sees roughly how long a message is, not exactly (Evolve Health's `pad`). */
function pad(data: Uint8Array): Uint8Array {
  const need = data.length + 4;
  let size = 256;
  while (size < need && size < 65536) size *= 2;
  if (size < need) size = Math.ceil(need / 65536) * 65536;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, data.length);
  out.set(data, 4);
  return out;
}

function unpad(padded: Uint8Array): Uint8Array {
  const len = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0);
  if (len > padded.length - 4) throw new Error('Could not decrypt');
  return padded.subarray(4, 4 + len);
}

const aad = (recipient: string, header: Uint8Array) => concatBytes(utf8ToBytes(AAD_LABEL + recipient), header.subarray(0, 1 + ID_LEN));

function randomNow(): number {
  return now() - (new DataView(randomBytes(4).buffer).getUint32(0) % TWO_DAYS);
}

/** A kind-14 rumor, as NIP-17 makes it: unsigned, so a leaked message does not prove its author. */
export const createRumor = (template: { kind: number; content: string; tags: string[][]; created_at: number }, nostrKey: Uint8Array): Rumor =>
  nip59.createRumor(template, nostrKey);

/** NIP-17's seal of `rumor` for `to` (NIP-44 from sender to recipient), signed Schnorr and ML-DSA by the sender. */
export function sealRumor(rumor: Rumor, sender: { nostrKey: Uint8Array; pq: PqKeys }, to: string): Event {
  const content = nip44.encrypt(JSON.stringify(rumor), nip44.getConversationKey(sender.nostrKey, to));
  return signHybrid({ kind: 13, content, created_at: randomNow(), tags: [] }, sender.nostrKey, sender.pq);
}

/** Gift-wraps a seal in version 2 for `to`, from a one-time Nostr key, like NIP-59. */
export async function wrapSeal(seal: Event, to: DmRecipient): Promise<Event> {
  const eph = randomBytes(32);
  const epk = x25519.getPublicKey(eph);
  const ssX = x25519.getSharedSecret(eph, to.xPub);
  eph.fill(0);
  const { ciphertext: ctM, sharedSecret: ssM } = await mlkemEncapsulate(to.kemPub);
  const key = hybridKey(ssM, ssX, ctM, epk, to.kemPub, to.xPub, to.pubkey);
  const header = concatBytes(Uint8Array.of(DM_VERSION), to.id, epk, ctM);
  const nonce = randomBytes(NONCE_LEN);
  const body = xchacha20poly1305(key, nonce, aad(to.pubkey, header)).encrypt(pad(utf8ToBytes(JSON.stringify(seal))));
  key.fill(0);
  const content = DM_PREFIX + base64.encode(concatBytes(header, nonce, body));
  return finalizeEvent({ kind: 1059, content, created_at: randomNow(), tags: [['p', to.pubkey]] }, generateSecretKey());
}

/** A rumor as a version 2 message for `to`: sealed by its sender, then gift-wrapped. */
export const wrapV2 = (rumor: Rumor, sender: { nostrKey: Uint8Array; pq: PqKeys }, to: DmRecipient): Promise<Event> =>
  wrapSeal(sealRumor(rumor, sender, to.pubkey), to);

export const isV2 = (wrap: Event): boolean => typeof wrap.content === 'string' && wrap.content.startsWith(DM_PREFIX);

export interface DmReader {
  nostrKey: Uint8Array;
  pubkey: string;
  /** This account's key pair with the given id, if it has one (`DmKeyring.find`). */
  keyFor(id: Uint8Array): Promise<DmKeyPair | undefined>;
}

const fail = (): never => {
  throw new Error('Could not decrypt');
};

async function openV2(wrap: Event, me: DmReader): Promise<Opened> {
  if (wrap.kind !== 1059 || wrap.content.length > MAX_CONTENT) fail();
  let bytes: Uint8Array;
  try {
    bytes = base64.decode(wrap.content.slice(DM_PREFIX.length));
  } catch {
    return fail();
  }
  if (bytes[0] !== DM_VERSION || bytes.length < MIN_LEN) fail();
  const header = bytes.subarray(0, HEADER_LEN);
  const id = header.subarray(1, 1 + ID_LEN);
  const epk = header.slice(1 + ID_LEN, 1 + ID_LEN + X_LEN);
  const ctM = header.slice(1 + ID_LEN + X_LEN);
  const keys = (await me.keyFor(id)) ?? fail();
  let ssX: Uint8Array;
  try {
    ssX = x25519.getSharedSecret(keys.xSecret, epk);
  } catch {
    return fail();
  }
  const ssM = await mlkemDecapsulate(keys.kemSeed, ctM);
  const key = hybridKey(ssM, ssX, ctM, epk, keys.kemPub, keys.xPub, me.pubkey);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(key, bytes.subarray(HEADER_LEN, HEADER_LEN + NONCE_LEN), aad(me.pubkey, header)).decrypt(bytes.subarray(HEADER_LEN + NONCE_LEN));
  } catch {
    return fail();
  } finally {
    key.fill(0);
  }
  const seal = JSON.parse(new TextDecoder().decode(unpad(plain))) as Event;
  if (seal?.kind !== 13 || !verifyEvent(seal)) fail();
  const rumor = JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(me.nostrKey, seal.pubkey))) as Rumor;
  if (rumor?.pubkey !== seal.pubkey || !Array.isArray(rumor.tags)) fail();
  // Addressed to this account, or this account's own copy of what it sent.
  if (seal.pubkey !== me.pubkey && !rumor.tags.some((t) => t[0] === 'p' && t[1] === me.pubkey)) fail();
  return { version: 2, rumor, seal };
}

/** Opens a gift wrap of either version. Throws for anything not for this account, or tampered with. */
export async function openWrap(wrap: Event, me: DmReader): Promise<Opened> {
  if (isV2(wrap)) return openV2(wrap, me);
  return { version: 1, rumor: nip59.unwrapEvent(wrap, me.nostrKey) };
}

/**
 * How a version 2 message's sender is known: `hybrid` when their ML-DSA signature verifies under their resolved key,
 * `schnorr` when no key resolves for them (the Schnorr seal still verified), `invalid` when their key resolves and the
 * ML-DSA signature is missing or wrong. Drop `invalid` messages.
 */
export function senderCheck(opened: Opened, pqKeyOf: KeyLookup): 'hybrid' | 'schnorr' | 'invalid' {
  if (opened.version !== 2 || !opened.seal) return 'schnorr';
  const key = pqKeyOf(opened.seal.pubkey);
  if (!key) return 'schnorr';
  return verifyPq(opened.seal, key) ? 'hybrid' : 'invalid';
}
