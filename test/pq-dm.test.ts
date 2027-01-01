import assert from 'node:assert/strict';
import { createHash, hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { x25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { DEFAULT_DM_MODE } from '../src/defaults.ts';
import { KIND } from '../src/kinds.ts';
import { MLKEM, mlkemEncapsulate } from '../src/mlkem.ts';
import { createPqBinding, generatePqKeys, keyLookup, signHybrid, type PqKeys } from '../src/pq.ts';
import {
  chooseVersion, createDmKeyEvent, createRumor, deriveDmKeys, dmKeyId, dmMode, DmKeyring, DM_PREFIX, DowngradeError,
  hybridKey, openWrap, parseDmKey, resolveDmKey, sealRumor, senderCheck, wrapSeal, wrapV2,
  type DmKeyPair, type DmPublicKey, type DmRecipient,
} from '../src/pqdm.ts';
import { fromRelay } from './helpers.ts';

interface Person {
  nostrKey: Uint8Array;
  pubkey: string;
  pqSeed: Uint8Array;
  pq: PqKeys;
  binding: Event;
  ring: DmKeyring;
}

function person(nostrKey = generateSecretKey(), pqSeed = randomBytes(32), binding?: Event): Person {
  const pq = generatePqKeys(pqSeed);
  return { nostrKey, pubkey: getPublicKey(nostrKey), pqSeed, pq, binding: binding ?? createPqBinding(nostrKey, pq, undefined, 1_790_000_000), ring: new DmKeyring(pqSeed) };
}

const reader = (p: Person) => ({ nostrKey: p.nostrKey, pubkey: p.pubkey, keyFor: (id: Uint8Array) => p.ring.find(id) });
const recipientOf = async (p: Person): Promise<DmRecipient> => ({ pubkey: p.pubkey, ...(await p.ring.current()) });
const lookup = (...people: Person[]) => keyLookup(people.map((p) => p.binding));
const message = (to: string, content = 'Order: 1 lamp, $40') => ({
  kind: 14, content, created_at: 1_790_000_100,
  tags: [['p', to], ['fairground', JSON.stringify({ type: 'fairground/order-paid', orderId: 'cd'.repeat(32), txid: 'TX' })]],
});

/** The bytes of a version 2 wrap, and a way to put changed bytes back. */
const body = (wrap: Event) => base64.decode(wrap.content.slice(DM_PREFIX.length));
const withBody = (wrap: Event, bytes: Uint8Array): Event => ({ ...wrap, content: DM_PREFIX + base64.encode(bytes) });
const OFF = { version: 0, id: 1, epk: 17, ctM: 49, nonce: 49 + MLKEM.ciphertext, body: 49 + MLKEM.ciphertext + 24 };

test('message keys come from the post-quantum seed, per epoch, not from the Nostr key', async () => {
  const seed = randomBytes(32);
  const a = await deriveDmKeys(seed, 0);
  const again = await deriveDmKeys(seed.slice(), 0);
  assert.deepEqual(again, a, 'the same seed gives the same keys on every device');
  const next = await deriveDmKeys(seed, 1);
  assert.notDeepEqual(next.xPub, a.xPub);
  assert.notDeepEqual(next.kemPub, a.kemPub);
  assert.notDeepEqual((await deriveDmKeys(randomBytes(32), 0)).kemPub, a.kemPub);
  assert.deepEqual(a.id, dmKeyId(a.xPub, a.kemPub));
  assert.equal(a.kemPub.length, MLKEM.publicKey);
  await assert.rejects(deriveDmKeys(seed, 32), /Bad key epoch/);
  await assert.rejects(deriveDmKeys(seed, -1), /Bad key epoch/);
});

test('the combiner is the one Evolve Health uses: HKDF-SHA-256 over both secrets, bound to both ciphertexts, both keys and the recipient', () => {
  const lp = (b: Uint8Array) => Buffer.concat([Buffer.from([b.length >>> 24, (b.length >>> 16) & 255, (b.length >>> 8) & 255, b.length & 255]), b]);
  const inputs = () => ({ ssM: randomBytes(32), ssX: randomBytes(32), ctM: randomBytes(MLKEM.ciphertext), epk: randomBytes(32), pkM: randomBytes(MLKEM.publicKey), pkX: randomBytes(32), ctx: 'ab'.repeat(32) });
  // Written from the formula in docs/protocol.md with node:crypto, independently of src/pqdm.ts.
  const reference = (i: ReturnType<typeof inputs>) => {
    const t = createHash('sha256').update(Buffer.concat([lp(Buffer.from(i.ctx)), lp(i.ctM), lp(i.epk), lp(i.pkM), lp(i.pkX)])).digest();
    return new Uint8Array(hkdfSync('sha256', Buffer.concat([i.ssM, i.ssX]), Buffer.alloc(32), Buffer.concat([Buffer.from('fairground/dm/v2/hybrid-box'), t]), 32));
  };
  const run = (i: ReturnType<typeof inputs>) => hybridKey(i.ssM.slice(), i.ssX.slice(), i.ctM, i.epk, i.pkM, i.pkX, i.ctx);
  const base = inputs();
  assert.deepEqual(run(base), reference(base));
  for (const field of ['ssM', 'ssX', 'ctM', 'epk', 'pkM', 'pkX'] as const) {
    const changed = { ...base, [field]: base[field].slice() };
    changed[field][0] ^= 1;
    assert.notDeepEqual(run(changed), run(base), `${field} is bound`);
  }
  assert.notDeepEqual(run({ ...base, ctx: 'cd'.repeat(32) }), run(base), 'the recipient is bound');
  assert.notDeepEqual(run({ ...base, ssM: base.ssX, ssX: base.ssM }), run(base), 'the two halves cannot be swapped');
  assert.throws(() => run({ ...base, ssX: new Uint8Array(32) }), /Could not decrypt/, 'an all-zero X25519 secret is refused');
  const wiped = { ssM: base.ssM.slice(), ssX: base.ssX.slice() };
  hybridKey(wiped.ssM, wiped.ssX, base.ctM, base.epk, base.pkM, base.pkX, base.ctx);
  assert.ok(wiped.ssM.every((b) => b === 0) && wiped.ssX.every((b) => b === 0), 'both secrets are wiped');
});

test('a version 2 message opens for its recipient and as the sender\'s own copy, with its data and a post-quantum sender', async () => {
  const [alice, bob] = [person(), person()];
  const rumor = createRumor(message(bob.pubkey), alice.nostrKey);
  const forBob = fromRelay(await wrapV2(rumor, alice, await recipientOf(bob)));
  const forAlice = fromRelay(await wrapV2(rumor, alice, await recipientOf(alice)));
  assert.equal(forBob.kind, 1059);
  assert.deepEqual(forBob.tags, [['p', bob.pubkey]]);
  assert.notEqual(forBob.pubkey, alice.pubkey, 'the wrap does not name the sender');
  assert.ok(!forBob.content.includes('lamp'));
  for (const [wrap, who] of [[forBob, bob], [forAlice, alice]] as const) {
    const opened = await openWrap(wrap, reader(who));
    assert.equal(opened.version, 2);
    assert.deepEqual(opened.rumor, rumor);
    assert.equal(senderCheck(opened, lookup(alice)), 'hybrid');
    assert.equal(senderCheck(opened, lookup()), 'schnorr', 'without the sender\'s binding, only Schnorr vouches for them');
  }
  await assert.rejects(openWrap(forBob, reader(alice)), /Could not decrypt/, 'the sender cannot open the recipient\'s copy with its own keys');
  await assert.rejects(openWrap(forBob, reader(person())), /Could not decrypt/);
});

test('version 1 messages still open, and a version 1 reader refuses version 2 instead of misreading it', async () => {
  const [alice, bob] = [person(), person()];
  const v1 = fromRelay(nip59.wrapEvent(message(bob.pubkey), alice.nostrKey, bob.pubkey));
  const opened = await openWrap(v1, reader(bob));
  assert.equal(opened.version, 1);
  assert.equal(opened.rumor.content, 'Order: 1 lamp, $40');
  assert.equal(senderCheck(opened, lookup(alice)), 'schnorr');
  const v2 = fromRelay(await wrapV2(createRumor(message(bob.pubkey), alice.nostrKey), alice, await recipientOf(bob)));
  assert.throws(() => nip59.unwrapEvent(v2, bob.nostrKey), 'an app from before version 2 cannot read it');
  await assert.rejects(openWrap({ ...v2, content: v2.content.slice(DM_PREFIX.length) }, reader(bob)), Error, 'without its mark it is not NIP-44 either');
});

test('messages written by the first version 2 code still open', async () => {
  const f = JSON.parse(readFileSync(new URL('./vectors/pq-dm-messages.json', import.meta.url), 'utf8'));
  const load = (p: { nostrKey: string; pqSeed: string; binding: Event }) => person(hexToBytes(p.nostrKey), hexToBytes(p.pqSeed), p.binding);
  const [sender, recipient] = [load(f.sender), load(f.recipient)];
  assert.equal(bytesToHex((await recipient.ring.current()).id), f.recipient.keyId, 'keys derive as they did');
  const v1 = await openWrap(f.v1, reader(recipient));
  assert.equal(v1.version, 1);
  assert.equal(v1.rumor.content, f.template.content);
  for (const [wrap, who] of [[f.v2, recipient], [f.v2Self, sender]] as const) {
    const opened = await openWrap(wrap, reader(who));
    assert.equal(opened.version, 2);
    assert.equal(opened.rumor.content, f.template.content);
    assert.deepEqual(opened.rumor.tags, f.template.tags);
    assert.equal(senderCheck(opened, lookup(sender)), 'hybrid');
  }
});

test('changing either half, the header or the body of a version 2 message is refused', async () => {
  const [alice, bob] = [person(), person()];
  const to = await recipientOf(bob);
  const wrap = fromRelay(await wrapV2(createRumor(message(bob.pubkey), alice.nostrKey), alice, to));
  const bytes = body(wrap);
  const flip = (at: number) => {
    const b = bytes.slice();
    b[at] ^= 1;
    return withBody(wrap, b);
  };
  const replace = (at: number, part: Uint8Array) => {
    const b = bytes.slice();
    b.set(part, at);
    return withBody(wrap, b);
  };
  const fresh = await mlkemEncapsulate(to.kemPub); // a valid ciphertext for the same key, with another secret
  const cases: [string, Event][] = [
    ['version', flip(OFF.version)],
    ['key id', flip(OFF.id)],
    ['X25519 ephemeral key', flip(OFF.epk + 5)],
    ['another valid X25519 ephemeral key', replace(OFF.epk, x25519.getPublicKey(randomBytes(32)))],
    ['all-zero (low-order) X25519 key', replace(OFF.epk, new Uint8Array(32))],
    ['ML-KEM ciphertext', flip(OFF.ctM + 700)],
    ['another valid ML-KEM ciphertext', replace(OFF.ctM, fresh.ciphertext)],
    ['nonce', flip(OFF.nonce)],
    ['encrypted seal', flip(OFF.body + 10)],
    ['tag', flip(bytes.length - 1)],
    ['truncated', withBody(wrap, bytes.subarray(0, bytes.length - 1))],
    ['header only', withBody(wrap, bytes.subarray(0, OFF.body))],
    ['not base64', { ...wrap, content: wrap.content + '!' }],
    ['another kind', { ...wrap, kind: 4 }],
  ];
  for (const [what, changed] of cases) await assert.rejects(openWrap(changed, reader(bob)), Error, what);
  assert.equal((await openWrap(wrap, reader(bob))).version, 2, 'the unchanged message still opens');
});

test('a message sealed to one account\'s keys does not open for another that republished those keys', async () => {
  const [alice, bob, mallory] = [person(), person(), person()];
  // Mallory publishes Bob's message keys as her own; Alice writes to "Mallory", then Mallory hands the wrap to Bob.
  const posing: DmRecipient = { ...(await recipientOf(bob)), pubkey: mallory.pubkey };
  const wrap = await wrapV2(createRumor(message(mallory.pubkey), alice.nostrKey), alice, posing);
  await assert.rejects(openWrap({ ...wrap, tags: [['p', bob.pubkey]] }, reader(bob)), /Could not decrypt/);
  await assert.rejects(openWrap(wrap, reader(mallory)), /Could not decrypt/);
});

test('a seal that does not name the reader, or whose rumor claims another author, is refused', async () => {
  const [alice, bob, carol] = [person(), person(), person()];
  const to = await recipientOf(bob);
  const elsewhere = sealRumor(createRumor(message(carol.pubkey), alice.nostrKey), alice, bob.pubkey);
  await assert.rejects(openWrap(await wrapSeal(elsewhere, to), reader(bob)), /Could not decrypt/, 'addressed to Carol');
  const impostor = sealRumor(createRumor(message(bob.pubkey), carol.nostrKey), alice, bob.pubkey);
  await assert.rejects(openWrap(await wrapSeal(impostor, to), reader(bob)), /Could not decrypt/, 'sealed by Alice, written as Carol');
});

test('a version 2 seal without a valid ML-DSA signature is dropped when the sender\'s key resolves', async () => {
  const [alice, bob] = [person(), person()];
  const to = await recipientOf(bob);
  const rumor = createRumor(message(bob.pubkey), alice.nostrKey);
  const good = sealRumor(rumor, alice, bob.pubkey);
  // Someone able to forge Schnorr re-signs the seal without its ML-DSA signature, or with another key's.
  const stripped = finalizeEvent({ kind: 13, content: good.content, created_at: good.created_at, tags: [] }, alice.nostrKey);
  const other = signHybrid({ kind: 13, content: good.content, created_at: good.created_at, tags: [] }, alice.nostrKey, generatePqKeys());
  for (const seal of [stripped, other]) {
    const opened = await openWrap(await wrapSeal(seal, to), reader(bob));
    assert.equal(senderCheck(opened, lookup(alice)), 'invalid');
    assert.equal(senderCheck(opened, lookup()), 'schnorr', 'with no binding to check against, it counts only as Schnorr-signed');
  }
});

test('a message key counts only with a valid ML-DSA signature under its author\'s resolved key', async () => {
  const bob = person();
  const keys = await bob.ring.current();
  const ev = fromRelay(createDmKeyEvent(bob.nostrKey, bob.pq, keys, 1_790_000_200));
  const parsed = parseDmKey(ev, lookup(bob));
  assert.ok(parsed);
  assert.deepEqual(parsed.kemPub, keys.kemPub);
  assert.deepEqual(parsed.id, keys.id);
  const resign = (tags: string[][], pq?: PqKeys) => {
    const t = { kind: KIND.dmKey, created_at: ev.created_at, content: '', tags };
    return fromRelay(pq ? signHybrid(t, bob.nostrKey, pq) : finalizeEvent(t, bob.nostrKey));
  };
  const base = ev.tags.filter((t) => t[0] !== 'pq');
  const set = (name: string, value: string) => base.map((t) => (t[0] === name ? [name, value] : t));
  const badKem = keys.kemPub.slice();
  badKem[0] = 0xff;
  badKem[1] |= 0x0f; // a coefficient of 4095, not below q
  const rejected: [string, Event, ReturnType<typeof keyLookup>][] = [
    ['Schnorr only (ML-DSA signature stripped)', resign(base), lookup(bob)],
    ['signed with an ML-DSA key that is not the bound one', resign(base, generatePqKeys()), lookup(bob)],
    ['author without a binding', ev, lookup()],
    ['author with competing bindings', ev, keyLookup([bob.binding, createPqBinding(bob.nostrKey, generatePqKeys(), undefined, 1_790_000_001)])],
    ['another algorithm', resign(set('alg', 'x25519'), bob.pq), lookup(bob)],
    ['ML-KEM key failing the FIPS 203 check', resign(set('ml-kem', base64.encode(badKem)), bob.pq), lookup(bob)],
    ['low-order X25519 key', resign(set('x25519', base64.encode(new Uint8Array(32))), bob.pq), lookup(bob)],
    ['epoch out of range', resign(set('epoch', '32'), bob.pq), lookup(bob)],
    ['epoch not canonical', resign(set('epoch', '00'), bob.pq), lookup(bob)],
    ['two ML-KEM keys', resign([...base, ['ml-kem', base64.encode(keys.kemPub)]], bob.pq), lookup(bob)],
    ['changed after signing', { ...ev, tags: ev.tags.map((t) => (t[0] === 'epoch' ? ['epoch', '1'] : t)) }, lookup(bob)],
  ];
  for (const [what, event, keyOf] of rejected) assert.equal(parseDmKey(event, keyOf), undefined, what);
});

test('the newest epoch wins, and the keyring still finds older ones', async () => {
  const bob = person();
  const events = await Promise.all([0, 2, 1].map(async (e, i) => createDmKeyEvent(bob.nostrKey, bob.pq, await bob.ring.at(e), 1_790_000_000 + (e === 0 ? 50 : i))));
  const resolved = resolveDmKey([...events, createDmKeyEvent(person().nostrKey, generatePqKeys(), await bob.ring.at(3))], bob.pubkey, lookup(bob));
  assert.equal(resolved?.epoch, 2);
  const ring = new DmKeyring(bob.pqSeed, 2);
  assert.equal((await ring.find((await bob.ring.at(1)).id))?.epoch, 1);
  assert.equal(await ring.find(randomBytes(16)), undefined);
  assert.equal((await ring.current()).epoch, 2);
});

test('sending never falls back to version 1 once a key was seen, nor in require mode, and v1 mode is today\'s behaviour', () => {
  const key = (epoch: number) => ({ epoch }) as DmPublicKey;
  assert.equal(DEFAULT_DM_MODE, 'v1');
  assert.equal(chooseVersion('v1', key(3), 3), 1, 'v1 sends NIP-17 whatever it knows');
  assert.equal(chooseVersion('prefer', key(0)), 2);
  assert.equal(chooseVersion('prefer', undefined), 1, 'first contact without a key: the older way');
  assert.throws(() => chooseVersion('prefer', undefined, 0), DowngradeError, 'a key seen before went missing');
  assert.throws(() => chooseVersion('prefer', key(1), 2), DowngradeError, 'an older key replayed');
  assert.equal(chooseVersion('prefer', key(2), 1), 2);
  assert.throws(() => chooseVersion('require', undefined), DowngradeError);
  assert.equal(chooseVersion('require', key(0)), 2);
  assert.equal(dmMode('prefer', 'v1'), 'prefer');
  assert.equal(dmMode(undefined, 'v1'), 'v1');
  assert.equal(dmMode('PREFER', 'v1'), 'v1', 'only the exact names switch it on');
});

test('the recipient\'s keys alone open a message: a wrong epoch key or the Nostr key is not enough', async () => {
  const [alice, bob] = [person(), person()];
  const wrap = await wrapV2(createRumor(message(bob.pubkey), alice.nostrKey), alice, await recipientOf(bob));
  const wrongEpoch: DmKeyPair = { ...(await bob.ring.at(1)), id: (await bob.ring.at(0)).id };
  await assert.rejects(openWrap(wrap, { ...reader(bob), keyFor: async () => wrongEpoch }), /Could not decrypt/);
  // A reader with the right X25519 key but not the ML-KEM one (what a quantum attacker who broke X25519 would hold).
  const halfRight: DmKeyPair = { ...(await bob.ring.at(0)), kemSeed: randomBytes(64) };
  await assert.rejects(openWrap(wrap, { ...reader(bob), keyFor: async () => halfRight }), /Could not decrypt/);
  // And with the ML-KEM key but the wrong X25519 key.
  const otherHalf: DmKeyPair = { ...(await bob.ring.at(0)), xSecret: randomBytes(32) };
  await assert.rejects(openWrap(wrap, { ...reader(bob), keyFor: async () => otherHalf }), /Could not decrypt/);
});
