/**
 * The post-quantum gift wrap for private reports (reports.ts, docs/protocol.md): NIP-59's rumor and seal inside a wrap
 * whose NIP-44 v2 conversation key also takes an X-Wing shared secret. Kept apart from reports.ts so the app loads it
 * only when it sends a report.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { base64 } from '@scure/base';
import * as nip44 from 'nostr-tools/nip44';
import { createRumor, createSeal } from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure';
import { KEM_SIZES, messageRumor, parseReport, reportText, type InboxKeys, type PrivateReport, type ReceivedReport, type ReportInbox } from './reports.ts';
import { now } from './tags.ts';

/** The `kem` tag's algorithm name: X-Wing, ML-KEM-768 with X25519 (draft-connolly-cfrg-xwing-kem). */
export const REPORT_KEM = 'ml-kem-768-x25519';
const WRAP_LABEL = utf8ToBytes('fairground/report-wrap/v1');

/** NIP-44 v2's shared secret: the x coordinate of the secp256k1 ECDH point (32 bytes). */
const sharedX = (secret: Uint8Array, pubkey: string) => secp256k1.getSharedSecret(secret, hexToBytes(`02${pubkey}`)).subarray(1, 33);

/**
 * The gift wrap's NIP-44 v2 conversation key, from both secrets and bound to the KEM ciphertext and both public keys:
 *
 *   prk = HKDF-Extract(SHA-256, salt = "fairground/report-wrap/v1", ikm = ecdh_x(32) || xwing_ss(32))
 *   key = HKDF-Expand(SHA-256, prk, info = "fairground/report-wrap/v1" || SHA-256(ct)(32) || wrap pubkey(32) || inbox pubkey(32), 32)
 *
 * Breaking it takes both secp256k1 ECDH and X-Wing (whose own combiner holds while either ML-KEM-768 or X25519 does).
 */
function wrapConversationKey(ecdhX: Uint8Array, kemShared: Uint8Array, cipherText: Uint8Array, wrapPubkey: string, inbox: string): Uint8Array {
  const prk = extract(sha256, concatBytes(ecdhX, kemShared), WRAP_LABEL);
  return expand(sha256, prk, concatBytes(WRAP_LABEL, sha256(cipherText), hexToBytes(wrapPubkey), hexToBytes(inbox)), 32);
}

/** NIP-59 dates wraps up to two days early, so their time says little about when they were sent. */
const randomPast = () => Math.round(now() - Math.random() * 2 * 86_400);

/**
 * A rumor sealed and gift-wrapped for the moderators. The rumor and the seal (kind 13, signed by the sender, NIP-44 v2
 * with their ordinary conversation key) are NIP-59's. The wrap (kind 1059, signed by the one-time key `once`) is too,
 * except that its NIP-44 v2 conversation key also takes an X-Wing shared secret (`wrapConversationKey`), and it carries
 * the X-Wing ciphertext in a `["kem", "ml-kem-768-x25519", <base64>]` tag. So someone who records traffic today and
 * breaks secp256k1 later still can't open it to learn who sent it.
 */
export function wrapForInbox(rumor: { kind: number; content: string; tags: string[][]; created_at: number }, senderKey: Uint8Array, inbox: ReportInbox, once = generateSecretKey()): Event {
  const seal = createSeal(createRumor(rumor, senderKey), senderKey, inbox.pubkey);
  const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(inbox.kem);
  const key = wrapConversationKey(sharedX(once, inbox.pubkey), sharedSecret, cipherText, getPublicKey(once), inbox.pubkey);
  return finalizeEvent(
    { kind: 1059, created_at: randomPast(), tags: [['p', inbox.pubkey], ['kem', REPORT_KEM, base64.encode(cipherText)]], content: nip44.v2.encrypt(JSON.stringify(seal), key) },
    once,
  );
}

/** A report as the app sends it: readable text and the report itself in a kind 14 rumor, wrapped for the moderators. The reporter keeps no copy. */
export const wrapReport = (report: PrivateReport, reporterKey: Uint8Array, inbox: ReportInbox, at = now()): Event =>
  wrapForInbox(messageRumor(inbox.pubkey, reportText(report), report, at), reporterKey, inbox);

/**
 * Opens a report's gift wrap with the moderators' keys: the report inside, or undefined when it holds none for them. A
 * wrap without exactly one well-formed `kem` tag is refused, so is a plain NIP-59 wrap: nothing is accepted on the
 * classical key alone.
 */
export function openReport(wrap: Event, keys: InboxKeys): ReceivedReport | undefined {
  try {
    const inbox = getPublicKey(keys.secret);
    const kem = wrap.tags.filter((t) => t[0] === 'kem');
    if (wrap.kind !== 1059 || kem.length !== 1 || kem[0][1] !== REPORT_KEM || typeof kem[0][2] !== 'string' || !verifyEvent(wrap)) return undefined;
    const cipherText = base64.decode(kem[0][2]);
    if (cipherText.length !== KEM_SIZES.cipherText) return undefined;
    const key = wrapConversationKey(sharedX(keys.secret, wrap.pubkey), ml_kem768_x25519.decapsulate(cipherText, keys.kemSecret), cipherText, wrap.pubkey, inbox);
    const seal = JSON.parse(nip44.v2.decrypt(wrap.content, key)) as Event;
    // The seal's checks are NIP-59's (as nostr-tools' unwrapEvent makes them): signed, and the rumor is the sealer's own.
    if (seal.kind !== 13 || !verifyEvent(seal)) return undefined;
    const rumor = JSON.parse(nip44.v2.decrypt(seal.content, nip44.v2.utils.getConversationKey(keys.secret, seal.pubkey))) as Event;
    if (rumor.pubkey !== seal.pubkey) return undefined;
    if (rumor.kind !== 14 || rumor.tags.find((t) => t[0] === 'p')?.[1] !== inbox || !Number.isSafeInteger(rumor.created_at)) return undefined;
    const report = parseReport(JSON.parse(rumor.tags.find((t) => t[0] === 'fairground')?.[1] ?? 'null'));
    return report && { id: getEventHash(rumor), from: rumor.pubkey, at: rumor.created_at, report };
  } catch {
    return undefined;
  }
}

