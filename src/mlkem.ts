/**
 * ML-KEM-1024 (FIPS 203) from libcrux-ml-kem 0.0.13, in Evolve Health's WebAssembly module
 * (vendor/evolve-health-wasm, byte for byte Evolve Health's reproducible build). The same library and the same module
 * Evolve Health wraps its keys with, so both projects rest on one reviewed KEM. This file follows Evolve Health's
 * web/src/lib/mlkem.mjs: a fresh instance per call whose buffers the module zeroes before release, and randomness
 * from the platform (crypto.getRandomValues), never from the module.
 */
import { randomBytes } from '@noble/hashes/utils.js';

export const MLKEM = Object.freeze({ seed: 64, publicKey: 1568, privateKey: 3168, ciphertext: 1568, random: 32, shared: 32 });

const WASM_URL = new URL('../vendor/evolve-health-wasm/argon2.wasm', import.meta.url);

interface Exports {
  memory: WebAssembly.Memory;
  eh_alloc(len: number): number;
  eh_free(ptr: number, len: number): void;
  eh_mlkem1024_keypair(seed: number, pk: number, sk: number): number;
  eh_mlkem1024_encapsulate(pk: number, m: number, ct: number, ss: number): number;
  eh_mlkem1024_decapsulate(sk: number, ct: number, ss: number): number;
}

let modulePromise: Promise<WebAssembly.Module> | undefined;

/** Node reads the file (fetch has no file: URLs there); browsers fetch the asset the bundler emitted. */
async function wasmBytes(): Promise<BufferSource> {
  if (WASM_URL.protocol === 'file:') {
    const fs = (globalThis as { process?: { getBuiltinModule?(id: string): unknown } }).process?.getBuiltinModule?.('node:fs') as
      | { readFileSync(path: URL): Uint8Array<ArrayBuffer> }
      | undefined;
    if (!fs) throw new Error('Could not load the encryption engine');
    return fs.readFileSync(WASM_URL);
  }
  const res = await fetch(WASM_URL);
  if (!res.ok) throw new Error(`Could not load the encryption engine (${res.status})`);
  return res.arrayBuffer();
}

function wasmModule(): Promise<WebAssembly.Module> {
  modulePromise ??= (async () => {
    const module = await WebAssembly.compile(await wasmBytes());
    // The module is pure computation: it must not ask for anything from the page.
    if (WebAssembly.Module.imports(module).length) throw new Error('Unexpected imports in the ML-KEM module');
    return module;
  })();
  return modulePromise;
}

type Io = { take(len: number): number; put(bytes: Uint8Array, len: number, what: string): number; get(ptr: number, len: number): Uint8Array };

async function withInstance<T>(fn: (x: Exports, io: Io) => T): Promise<T> {
  const x = (await WebAssembly.instantiate(await wasmModule(), {})).exports as unknown as Exports;
  const bufs: [number, number][] = [];
  const take = (len: number) => {
    const ptr = x.eh_alloc(len);
    bufs.push([ptr, len]);
    return ptr;
  };
  const put = (bytes: Uint8Array, len: number, what: string) => {
    if (!(bytes instanceof Uint8Array) || bytes.length !== len) throw new Error(`ML-KEM-1024 ${what} must be ${len} bytes`);
    const ptr = take(len);
    new Uint8Array(x.memory.buffer, ptr, len).set(bytes);
    return ptr;
  };
  const get = (ptr: number, len: number) => new Uint8Array(x.memory.buffer, ptr, len).slice();
  try {
    return fn(x, { take, put, get });
  } finally {
    for (const [ptr, len] of bufs) x.eh_free(ptr, len);
  }
}

function check(code: number, what: string): void {
  if (code === -2) throw new Error(`Invalid ML-KEM-1024 ${what}`);
  if (code !== 0) throw new Error(`ML-KEM-1024 failed (${code})`);
}

/**
 * The FIPS 203 encapsulation key check (section 7.2) without the module, so a published key can be refused where it
 * arrives: 1,568 bytes, and each 12-bit coefficient in the first 1,536 is below q = 3329. Encapsulation repeats it.
 */
export function mlkemPublicKeyOk(publicKey: Uint8Array): boolean {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== MLKEM.publicKey) return false;
  for (let i = 0; i < 1536; i += 3) {
    const [a, b, c] = [publicKey[i], publicKey[i + 1], publicKey[i + 2]];
    if ((a | ((b & 0x0f) << 8)) >= 3329 || ((b >> 4) | (c << 4)) >= 3329) return false;
  }
  return true;
}

/** ML-KEM.KeyGen_internal(d, z) with `seed` = d ‖ z (64 bytes): the key pair is a function of the seed. */
export function mlkemKeyPair(seed: Uint8Array): Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }> {
  return withInstance((x, { take, put, get }) => {
    const s = put(seed, MLKEM.seed, 'seed'), pk = take(MLKEM.publicKey), sk = take(MLKEM.privateKey);
    check(x.eh_mlkem1024_keypair(s, pk, sk), 'seed');
    return { publicKey: get(pk, MLKEM.publicKey), privateKey: get(sk, MLKEM.privateKey) };
  });
}

/** Encapsulates to `publicKey` after the FIPS 203 key check. `m` is given only by known-answer tests. */
export function mlkemEncapsulate(publicKey: Uint8Array, m: Uint8Array = randomBytes(MLKEM.random)): Promise<{ ciphertext: Uint8Array; sharedSecret: Uint8Array }> {
  return withInstance((x, { take, put, get }) => {
    const pk = put(publicKey, MLKEM.publicKey, 'public key'), r = put(m, MLKEM.random, 'randomness');
    const ct = take(MLKEM.ciphertext), ss = take(MLKEM.shared);
    check(x.eh_mlkem1024_encapsulate(pk, r, ct, ss), 'public key');
    return { ciphertext: get(ct, MLKEM.ciphertext), sharedSecret: get(ss, MLKEM.shared) };
  });
}

/**
 * Decapsulates with a 3,168-byte private key, or with the 64-byte seed it comes from. A changed ciphertext is not an
 * error: it gives an unrelated secret (implicit rejection), so the AEAD after it fails.
 */
export function mlkemDecapsulate(privateKeyOrSeed: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  return withInstance((x, { take, put, get }) => {
    let sk: number;
    if (privateKeyOrSeed?.length === MLKEM.seed) {
      const s = put(privateKeyOrSeed, MLKEM.seed, 'seed');
      sk = take(MLKEM.privateKey);
      check(x.eh_mlkem1024_keypair(s, take(MLKEM.publicKey), sk), 'seed');
    } else {
      sk = put(privateKeyOrSeed, MLKEM.privateKey, 'private key');
    }
    const ct = put(ciphertext, MLKEM.ciphertext, 'ciphertext'), ss = take(MLKEM.shared);
    check(x.eh_mlkem1024_decapsulate(sk, ct, ss), 'private key');
    return get(ss, MLKEM.shared);
  });
}
