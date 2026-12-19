/**
 * The Evolve account page's leaf handoff, Fairground side (`src/leaf.ts`, `app/src/leaf.tsx`): every validation rule,
 * the conflict rule, the `used` flag, and spec vectors C1-C6 through Fairground's own key code.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { npubEncode, nsecEncode } from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import { ACCOUNT_ORIGIN, accountOrigin, checkLeafMessage, conflict, leafIdentity, type LocalAccount } from '../src/leaf.ts';
import { generatePqKeys } from '../src/pq.ts';
import { walletAddress, walletSeed } from '../src/walletkey.ts';

// Frozen values from the Evolve account spec, section 8 (a copy of its py.json).
const V: Record<string, string | number> = JSON.parse(readFileSync(new URL('./vectors/evolve-account-v1.json', import.meta.url), 'utf8'));
const vec = (name: string) => V[name] as string;

const R0 = Uint8Array.from({ length: 32 }, (_, i) => i);
const R1 = new Uint8Array(32).fill(0xff);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const label = (s: string) => new TextEncoder().encode(s);
const derive = (ikm: Uint8Array, info: string) => hkdf(sha256, ikm, undefined, label(info), 32);
const sFairground = (r: Uint8Array) => derive(r, 'evolve/v1/fairground/seed');

/** Spec 2: the first candidate that is a valid secp256k1 scalar. */
function nostrKey(r: Uint8Array, gen: number): { key: Uint8Array; index: number } {
  for (let i = 0; i < 256; i++) {
    const key = derive(sFairground(r), `evolve/v1/fairground/${gen}/nostr-key/${i}`);
    const k = BigInt(`0x${bytesToHex(key)}`);
    if (k >= 1n && k < N) return { key, index: i };
  }
  throw new Error('no valid candidate');
}

const C1 = vec('C1 nostr R0 gen0');
const C3 = vec('C3 xonly');
const C4 = vec('C4 pq seed');
const ID = '0123456789abcdef0123456789abcdef';

/** A valid leaf message for C1 and C4, with `patch` applied on top. */
function message(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'evolve-leaf', v: 1, id: ID, app: 'fairground', op: 'ensure', gen: 0,
    secret: { nostr_key: C1, pq_seed: C4 }, expect: { pubkey: C3 },
    ...patch,
  };
}
const check = (data: unknown, origin = ACCOUNT_ORIGIN, fromOpener = true) => checkLeafMessage(origin, fromOpener, data);
const ignored = (data: unknown, origin?: string, fromOpener?: boolean) => assert.deepEqual(check(data, origin, fromOpener), { kind: 'ignore' });

test('C1, C2: Nostr keys come from S_fairground, and candidate 0 is accepted for R0 and R1, generations 0 and 1', () => {
  assert.equal(bytesToHex(sFairground(R0)), vec('B fairground R0'));
  assert.equal(bytesToHex(sFairground(R1)), vec('B fairground R1'));
  for (const [r, name] of [[R0, 'R0'], [R1, 'R1']] as const) {
    for (const gen of [0, 1]) {
      const { key, index } = nostrKey(r, gen);
      assert.equal(bytesToHex(key), vec(`C1 nostr ${name} gen${gen}`));
      assert.equal(index, V[`C2 i ${name} gen${gen}`]);
    }
  }
});

test('C3: getPublicKey gives the x-only key and npub, and the page shows exactly those', () => {
  assert.equal(getPublicKey(hexToBytes(C1)), C3);
  assert.equal(npubEncode(C3), vec('C3 npub'));
  const shown = leafIdentity(hexToBytes(C1));
  assert.equal(shown.pubkey, C3);
  assert.equal(shown.npub, vec('C3 npub'));
});

test('C4: the ML-DSA-65 seed comes from S_fairground, and generatePqKeys gives the expected public key', () => {
  assert.equal(bytesToHex(derive(sFairground(R0), 'evolve/v1/fairground/0/ml-dsa-65-seed')), C4);
  assert.equal(bytesToHex(sha256(generatePqKeys(hexToBytes(C4)).publicKey)), vec('C4 sha256(ml-dsa-65 pub)'));
});

test('C5: walletSeed and the wallet address the page shows', () => {
  assert.equal(bytesToHex(walletSeed(hexToBytes(C1))), vec('C5 wallet seed'));
  assert.equal(walletAddress(hexToBytes(C1)), vec('C5 algorand'));
  assert.equal(leafIdentity(hexToBytes(C1)).wallet, vec('C5 algorand'));
});

test('C6: only scalars from 1 to n - 1 are accepted as Nostr keys', () => {
  const hex = (n: bigint) => n.toString(16).padStart(64, '0');
  for (const bad of [0n, N, 2n ** 256n - 1n]) ignored(message({ secret: { nostr_key: hex(bad), pq_seed: C4 } }));
  const top = hexToBytes(hex(N - 1n));
  const accepted = check(message({ secret: { nostr_key: hex(N - 1n), pq_seed: C4 }, expect: { pubkey: getPublicKey(top) } }));
  assert.equal(accepted.kind, 'ok');
});

test('a valid leaf message is accepted for ensure and signin, with its keys as bytes', () => {
  for (const op of ['ensure', 'signin']) {
    const result = check(message({ op, gen: 999 }));
    assert.equal(result.kind, 'ok');
    if (result.kind !== 'ok') return;
    assert.deepEqual(
      { ...result.request, nostrKey: bytesToHex(result.request.nostrKey), pqSeed: bytesToHex(result.request.pqSeed) },
      { id: ID, op, gen: 999, nostrKey: C1, pqSeed: C4, pubkey: C3 },
    );
  }
  assert.equal(check(message({ gen: 0 })).kind, 'ok');
});

test('only the exact account origin counts, and only from the window that opened the page', () => {
  for (const origin of [
    'https://www.evolvetech.dev', 'https://fairground.evolvetech.dev', 'http://account.evolvetech.dev',
    'https://account.evolvetech.dev.example.com', 'https://account.evolvetech.dev:8443', 'https://ACCOUNT.evolvetech.dev',
    'https://evolvetech.dev', 'null', '', 'http://127.0.0.1:5199',
  ]) ignored(message(), origin);
  ignored(message(), ACCOUNT_ORIGIN, false);
  assert.equal(check(message()).kind, 'ok');
});

test('a loopback account page counts only when a build names it, and only loopback http origins can be named', () => {
  assert.equal(accountOrigin(), ACCOUNT_ORIGIN);
  for (const dev of ['http://127.0.0.1:5199', 'http://localhost:8787', 'http://localhost', 'http://[::1]:5173']) {
    assert.equal(accountOrigin(dev), dev);
    assert.equal(checkLeafMessage(dev, true, message(), accountOrigin(dev)).kind, 'ok');
    ignored(message(), dev);
  }
  for (const dev of [
    '', 'https://evil.example', 'https://localhost:5199', 'http://localhost.evil.example', 'http://127.0.0.1:5199/',
    'http://127.0.0.1:0', 'http://127.0.0.2:5199', 'http://user@localhost:5199', 'http://localhost:5199#x', 'true',
  ]) assert.equal(accountOrigin(dev), ACCOUNT_ORIGIN, dev);
  assert.equal(accountOrigin(true as unknown as string), ACCOUNT_ORIGIN);
});

test('anything but a plain object with exactly the Fairground key set is ignored', () => {
  for (const data of [null, undefined, 'evolve-leaf', 42, [], [message()], JSON.stringify(message()), new Map()]) ignored(data);
  for (const key of Object.keys(message())) {
    const without = message();
    delete without[key];
    ignored(without);
  }
  for (const extra of [{ nodes: [] }, { claim: null }, { index: 0 }, { leaf: {} }, { error: null }]) ignored(message(extra));
});

test('type, version, app and op must be exact', () => {
  for (const type of ['evolve-leaf:hello', 'evolve-leaf:result', 'evolve-leaf:attach-request', 'Evolve-leaf', 1]) ignored(message({ type }));
  for (const v of ['1', 2, 0, true, null]) ignored(message({ v }));
  for (const app of ['drive', 'health', 'Fairground', 'fairground ', null]) ignored(message({ app }));
  for (const op of ['create', 'Ensure', 'attach', '', null]) ignored(message({ op }));
});

test('id is exactly 32 lowercase hex characters', () => {
  for (const id of [ID.slice(1), `${ID}0`, ID.toUpperCase(), `${ID.slice(1)}g`, 123, null]) ignored(message({ id }));
});

test('gen is an integer from 0 to 999', () => {
  for (const gen of [-1, 1000, 1.5, '0', Number.NaN, Number.POSITIVE_INFINITY, null, 10n]) ignored(message({ gen }));
});

test('secret and expect have exactly their keys, each 64 lowercase hex characters', () => {
  const pubkey = { pubkey: C3 };
  for (const secret of [
    null, 'x', [], { nostr_key: C1 }, { pq_seed: C4 }, { nostr_key: C1, pq_seed: C4, extra: '' },
    { nostr_key: C1.toUpperCase(), pq_seed: C4 }, { nostr_key: C1, pq_seed: C4.slice(2) }, { nostr_key: `${C1}00`, pq_seed: C4 },
    { nostr_key: C1, pq_seed: hexToBytes(C4) }, { kit_secret_key: C1.slice(32), account_sign_seed: C4 },
  ]) ignored(message({ secret }));
  for (const expect of [null, {}, { pubkey: C3.toUpperCase() }, { pubkey: C3.slice(2) }, { ...pubkey, acct: 'x' }, { account_id: C3 }]) {
    ignored(message({ expect }));
  }
});

test('keys for another account than the one expected are refused, and the page is told', () => {
  const other = getPublicKey(hexToBytes(vec('C1 nostr R0 gen1')));
  assert.deepEqual(check(message({ gen: 7, expect: { pubkey: other } })), { kind: 'mismatch', id: ID, gen: 7, pubkey: other });
});

const incoming = { pubkey: C3, pqSeed: hexToBytes(C4) };
const otherAccount = { pubkey: getPublicKey(hexToBytes(vec('C1 nostr R1 gen0'))), pqSeed: '11'.repeat(32) };
const local = (patch: Partial<LocalAccount>): LocalAccount => ({ used: false, vault: false, ...patch });

test('conflict rule: no account is stored, the same account is left alone', () => {
  assert.equal(conflict(local({}), incoming), 'store');
  assert.equal(conflict(local({ used: true }), incoming), 'store');
  for (const used of [false, true]) for (const vault of [false, true]) {
    assert.equal(conflict(local({ account: { pubkey: C3, pqSeed: C4 }, used, vault }), incoming), 'same');
  }
});

test('conflict rule: an unused account is replaced only once its wallet is seen empty', () => {
  assert.equal(conflict(local({ account: otherAccount, wallet: { algo: 0n } }), incoming), 'replace');
  assert.equal(conflict(local({ account: otherAccount }), incoming), 'keep', 'wallet not read yet, or no node answered');
  assert.equal(conflict(local({ account: otherAccount, wallet: { algo: 100_000n } }), incoming), 'keep', 'a funded wallet');
});

test('conflict rule: a used account is kept by default', () => {
  assert.equal(conflict(local({ account: otherAccount, used: true, wallet: { algo: 0n } }), incoming), 'keep');
  assert.equal(conflict(local({ account: otherAccount, used: true }), incoming), 'keep');
});

test('conflict rule: a username sign-in or a different post-quantum key is never replaced here', () => {
  assert.equal(conflict(local({ account: otherAccount, vault: true, wallet: { algo: 0n } }), incoming), 'vault');
  assert.equal(conflict(local({ vault: true }), incoming), 'vault');
  assert.equal(conflict(local({ account: { pubkey: C3, pqSeed: '22'.repeat(32) }, wallet: { algo: 0n } }), incoming), 'pq');
});

// The app's account module, against a localStorage in memory; its `@core/` imports point at src/.
registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier.startsWith('@core/') ? nextResolve(new URL(`../src/${specifier.slice(6)}`, import.meta.url).href, context) : nextResolve(specifier, context);
  },
});
const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  },
});
interface AccountModule {
  loadOrCreateAccount(): { account: { pubkey: string; nostrKey: Uint8Array }; isNew: boolean };
  isUsed(pubkey: string): boolean;
  backupCode(account: { nostrKey: Uint8Array }): string;
  restoreAccount(code: string): { pubkey: string };
  storedAccount(): { nostrKey: Uint8Array; pqSeed: string } | undefined;
  storeLeafAccount(nostrKey: Uint8Array, pqSeed: Uint8Array): boolean;
}
// Imported by URL so the root typecheck doesn't follow the app's path aliases.
const app: AccountModule = await import(new URL('../app/src/lib/account.ts', import.meta.url).href);
const storage: { markUsed(): void } = await import(new URL('../app/src/lib/storage.ts', import.meta.url).href);
const used = () => store.get('fairground.used');

test('a silently created account is unused until it shows its backup code', () => {
  store.clear();
  const { account, isNew } = app.loadOrCreateAccount();
  assert.ok(isNew);
  assert.equal(app.isUsed(account.pubkey), false);
  assert.equal(app.loadOrCreateAccount().isNew, false);
  assert.equal(app.isUsed(account.pubkey), false, 'loading it again changes nothing');
  assert.match(app.backupCode(account), /^fairground:nsec1/);
  assert.equal(used(), '"1"');
  assert.equal(app.isUsed(account.pubkey), true);
});

test('markUsed records "1" once, through the app storage', () => {
  store.clear();
  storage.markUsed();
  storage.markUsed();
  assert.equal(used(), '"1"');
  assert.deepEqual([...store.keys()], ['fairground.used']);
  store.clear();
  const { account } = app.loadOrCreateAccount();
  store.set('fairground.used', '1');
  assert.equal(app.isUsed(account.pubkey), true, 'any value of the flag counts, also one written without JSON');
});

test('an account from before the flag is marked used on its first load', () => {
  store.clear();
  const { account } = app.loadOrCreateAccount();
  store.delete('fairground.autoCreated');
  assert.equal(used(), undefined);
  assert.equal(app.loadOrCreateAccount().account.pubkey, account.pubkey);
  assert.equal(used(), '"1"');
});

test('an account restored or handed over counts as used', () => {
  store.clear();
  app.loadOrCreateAccount();
  assert.equal(app.restoreAccount(`fairground:${nsecEncode(hexToBytes(C1))}:${C4}`).pubkey, C3);
  assert.equal(app.isUsed(C3), true);
  app.loadOrCreateAccount();
  assert.equal(used(), '"1"', 'and the flag is written on the next load');

  store.clear();
  app.loadOrCreateAccount();
  assert.equal(app.storeLeafAccount(hexToBytes(C1), hexToBytes(C4)), true);
  assert.equal(used(), '"1"');
  const stored = app.storedAccount()!;
  assert.equal(getPublicKey(stored.nostrKey), C3);
  assert.equal(stored.pqSeed, C4);
});

test('inert: nothing in the app links to /leaf/, and the page talks only to the account origin', () => {
  const appDir = new URL('../app/', import.meta.url);
  const files = (dir: URL): URL[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(new URL(`${e.name}/`, dir)) : [new URL(e.name, dir)]));
  const text = [new URL('index.html', appDir), ...files(new URL('src/', appDir)), ...files(new URL('public/', appDir))]
    .filter((f) => /\.(tsx?|html|css|json|webmanifest|svg)$/.test(f.pathname) && !f.pathname.endsWith('/src/leaf.tsx'));
  assert.ok(text.length > 20);
  for (const file of text) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (/leaf\//i.test(line)) assert.match(line.trim(), /^(\*|\/\*\*|\/\/)/, `only comments mention it: ${file.pathname}`);
    }
  }
  const page = readFileSync(new URL('src/leaf.tsx', appDir), 'utf8');
  assert.equal(page.match(/postMessage\(/g)?.length, 2);
  assert.equal(page.match(/postMessage\([^;]*, ACCOUNT\);/g)?.length, 2, 'hello and result, both to ACCOUNT only');
  assert.doesNotMatch(page, /innerHTML|console\.|localStorage|nsecEncode|backupCode|['"]\*['"]/);
});
