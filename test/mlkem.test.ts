import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { MLKEM, mlkemDecapsulate, mlkemEncapsulate, mlkemKeyPair, mlkemPublicKeyOk } from '../src/mlkem.ts';

/**
 * Evolve Health's tests/mlkem1024-acvp.json (commit 26b5623), unchanged: 47 ML-KEM-1024 cases picked from NIST
 * ACVP-Server, FIPS 203 internal functions. Its "source" names the two NIST files and their SHA-256; every case was
 * compared with them on 2026-12-31. Pinned here so the file cannot change without this test changing too.
 */
const VECTORS = new URL('./vectors/mlkem1024-acvp.json', import.meta.url);
const VECTORS_SHA256 = 'ef4a652eb29bc47306fa68bb442bb9cda8e7af430280b4c56c99d91c55b0e6c8';
const WASM_SHA256 = '5946e52b93d121bbf394cf1aca1dedc057a0ca60c5e95bdcaa672a537d24e4a2';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unhex = (h: string) => hexToBytes(h.toLowerCase());

interface Vectors {
  source: Record<string, { sha256: string }>;
  keyGen: { tcId: number; d: string; z: string; ekSha256: string; dkSha256: string }[];
  encapsulation: { tcId: number; ek: string; m: string; cSha256: string; k: string }[];
  decapsulation: { tcId: number; reason: string; dk: string; c: string; k: string }[];
  encapsulationKeyCheck: { tcId: number; testPassed: boolean; reason: string; ek: string }[];
  decapsulationKeyCheck: { tcId: number; testPassed: boolean; reason: string; dk: string }[];
}

const raw = readFileSync(VECTORS);
const v = JSON.parse(raw.toString('utf8')) as Vectors;

test('the vector file and the module are the pinned ones', () => {
  assert.equal(sha(raw), VECTORS_SHA256);
  assert.equal(v.source.keyGen.sha256, '1708c2d54d17a53577cd56694c002ef7a6687baaf05d567a077fee770a56d713');
  assert.equal(v.source.encapDecap.sha256, '42d4cf0816c9998fd43259ffd28773944be096a94dff2140346fa3f6de75f055');
  assert.equal(sha(readFileSync(new URL('../vendor/evolve-health-wasm/argon2.wasm', import.meta.url))), WASM_SHA256);
});

test('ML-KEM-1024 (libcrux, in the vendored module) matches the NIST ACVP known answers', async () => {
  for (const t of v.keyGen) {
    const { publicKey, privateKey } = await mlkemKeyPair(unhex(t.d + t.z));
    assert.equal(sha(publicKey), t.ekSha256, `keyGen ${t.tcId}: ek`);
    assert.equal(sha(privateKey), t.dkSha256, `keyGen ${t.tcId}: dk`);
  }
  for (const t of v.encapsulation) {
    const { ciphertext, sharedSecret } = await mlkemEncapsulate(unhex(t.ek), unhex(t.m));
    assert.equal(sha(ciphertext), t.cSha256, `encapsulation ${t.tcId}: c`);
    assert.equal(bytesToHex(sharedSecret), t.k.toLowerCase(), `encapsulation ${t.tcId}: k`);
  }
  // Valid ciphertexts, and modified ones, which give the implicit-rejection secret instead of an error.
  for (const t of v.decapsulation) {
    assert.equal(bytesToHex(await mlkemDecapsulate(unhex(t.dk), unhex(t.c))), t.k.toLowerCase(), `decapsulation ${t.tcId} (${t.reason})`);
  }
  for (const t of v.encapsulationKeyCheck) {
    assert.equal(mlkemPublicKeyOk(unhex(t.ek)), t.testPassed, `${t.tcId} (${t.reason})`);
    const run = mlkemEncapsulate(unhex(t.ek));
    if (t.testPassed) await run;
    else await assert.rejects(run, /Invalid ML-KEM-1024 public key/, `${t.tcId} (${t.reason})`);
  }
  for (const t of v.decapsulationKeyCheck) {
    const run = mlkemDecapsulate(unhex(t.dk), new Uint8Array(MLKEM.ciphertext));
    if (t.testPassed) await run;
    else await assert.rejects(run, /Invalid ML-KEM-1024 private key/, `${t.tcId} (${t.reason})`);
  }
  const count = v.keyGen.length + v.encapsulation.length + v.decapsulation.length + v.encapsulationKeyCheck.length + v.decapsulationKeyCheck.length;
  assert.equal(count, 47);
  await assert.rejects(mlkemKeyPair(new Uint8Array(63)), /must be 64 bytes/);
  await assert.rejects(mlkemDecapsulate(new Uint8Array(MLKEM.seed), new Uint8Array(MLKEM.ciphertext - 1)), /must be 1568 bytes/);
});

test('libcrux and an independent implementation (noble) agree on keys, ciphertexts and secrets', async () => {
  for (let i = 0; i < 4; i++) {
    const seed = randomBytes(64), m = randomBytes(32);
    const ours = await mlkemKeyPair(seed);
    const theirs = ml_kem1024.keygen(seed);
    assert.deepEqual(ours.publicKey, theirs.publicKey);
    assert.deepEqual(ours.privateKey, theirs.secretKey);
    const enc = await mlkemEncapsulate(ours.publicKey, m);
    const encNoble = ml_kem1024.encapsulate(theirs.publicKey, m);
    assert.deepEqual(enc.ciphertext, encNoble.cipherText);
    assert.deepEqual(enc.sharedSecret, encNoble.sharedSecret);
    // Decapsulation from the seed, and across implementations, including a changed ciphertext.
    assert.deepEqual(await mlkemDecapsulate(seed, encNoble.cipherText), encNoble.sharedSecret);
    const changed = enc.ciphertext.slice();
    changed[i * 100] ^= 1;
    assert.deepEqual(await mlkemDecapsulate(seed, changed), ml_kem1024.decapsulate(changed, theirs.secretKey));
    assert.notDeepEqual(await mlkemDecapsulate(seed, changed), enc.sharedSecret);
  }
});

test('the public key check refuses out-of-range coefficients, as libcrux does', async () => {
  const { publicKey } = await mlkemKeyPair(randomBytes(64));
  assert.equal(mlkemPublicKeyOk(publicKey), true);
  const changed = (edit: (k: Uint8Array) => void) => {
    const k = publicKey.slice();
    edit(k);
    return k;
  };
  for (const k of [
    changed((k) => { k[0] = 0x01; k[1] = (k[1] & 0xf0) | 0x0d; }), // first coefficient = q = 3329
    changed((k) => { k[1535] = 0xff; }), // last coefficient at least 4080
  ]) {
    assert.equal(mlkemPublicKeyOk(k), false);
    await assert.rejects(mlkemEncapsulate(k), /Invalid ML-KEM-1024 public key/);
  }
  assert.equal(mlkemPublicKeyOk(publicKey.slice(0, 1567)), false);
});
