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
import {
  ACCOUNT_ORIGIN, accountOrigin, checkLeafMessage, conflict, leafIdentity, mayProceed, startLeafReceiver,
  type Device, type DeviceAccount, type LeafDevice, type LeafView,
} from '../src/leaf.ts';
import { generatePqKeys } from '../src/pq.ts';
import { walletAddress, walletSeed, type WalletState } from '../src/walletkey.ts';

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
const identity = (name: string, pqSeed: string): DeviceAccount => ({ ...leafIdentity(hexToBytes(vec(name))), pqSeed });
/** The account the messages carry, another one, and a third. */
const mine = identity('C1 nostr R0 gen0', C4);
const other = identity('C1 nostr R1 gen0', '11'.repeat(32));
const third = identity('C1 nostr R1 gen1', '33'.repeat(32));
const device = (patch: Partial<Device>): Device => ({ account: 'none', used: false, vault: false, ...patch });
const wallet = (algo: bigint): WalletState => ({ address: '', algo, minimum: 100_000n, usdc: 0n, active: algo > 0n });

test('conflict rule: no account is stored, the same account is left alone', () => {
  assert.equal(conflict(device({}), undefined, incoming), 'store');
  assert.equal(conflict(device({ used: true }), undefined, incoming), 'store');
  for (const used of [false, true]) for (const vault of [false, true]) {
    assert.equal(conflict(device({ account: mine, used, vault }), undefined, incoming), 'same');
  }
});

test('conflict rule: an unused account is replaced only once its wallet is seen empty', () => {
  assert.equal(conflict(device({ account: other }), wallet(0n), incoming), 'replace');
  assert.equal(conflict(device({ account: other }), 'unavailable', incoming), 'keep', 'no node answered');
  assert.equal(conflict(device({ account: other }), wallet(100_000n), incoming), 'keep', 'a funded wallet');
  assert.equal(conflict(device({ account: other }), undefined, incoming), 'checking', 'not read yet: neither kept nor replaced');
});

test('conflict rule: a used account is kept by default', () => {
  assert.equal(conflict(device({ account: other, used: true }), wallet(0n), incoming), 'keep');
  assert.equal(conflict(device({ account: other, used: true }), undefined, incoming), 'keep');
});

test('conflict rule: a username sign-in, another post-quantum key or unreadable data is never replaced here', () => {
  assert.equal(conflict(device({ account: other, vault: true }), wallet(0n), incoming), 'vault');
  assert.equal(conflict(device({ vault: true }), undefined, incoming), 'vault');
  assert.equal(conflict(device({ account: { ...mine, pqSeed: '22'.repeat(32) } }), wallet(0n), incoming), 'pq');
  assert.equal(conflict(device({ account: 'unreadable', used: true }), wallet(0n), incoming), 'unreadable');
});

test('re-check: a click goes ahead only when the device is exactly what was shown and the rule still gives its answer', () => {
  const shown = device({ account: other });
  assert.equal(mayProceed('replace', shown, device({ account: other }), wallet(0n), incoming), true);
  assert.equal(mayProceed('replace', shown, device({ account: third }), wallet(0n), incoming), false, 'another account');
  assert.equal(mayProceed('replace', shown, device({ account: { ...other, pqSeed: '44'.repeat(32) } }), wallet(0n), incoming), false, 'another seed');
  assert.equal(mayProceed('replace', shown, device({ account: other, used: true }), wallet(0n), incoming), false, 'used since');
  assert.equal(mayProceed('replace', shown, device({ account: other, vault: true }), wallet(0n), incoming), false, 'signed in since');
  assert.equal(mayProceed('replace', shown, device({}), wallet(0n), incoming), false, 'erased since');
  assert.equal(mayProceed('replace', shown, shown, wallet(1n), incoming), false, 'a funded wallet');
  assert.equal(mayProceed('erase', shown, shown, wallet(0n), incoming), false, 'erasing is for a kept account');
  const used = device({ account: other, used: true });
  assert.equal(mayProceed('erase', used, used, wallet(0n), incoming), true);
  assert.equal(mayProceed('replace', used, used, wallet(0n), incoming), false, 'a used account needs the second confirmation');
  assert.equal(mayProceed('store', device({}), device({}), undefined, incoming), true);
  assert.equal(mayProceed('store', device({}), device({ account: other }), undefined, incoming), false, 'an account appeared');
  assert.equal(mayProceed('store', device({}), device({ account: 'unreadable', used: true }), undefined, incoming), false);
  assert.equal(mayProceed('same', device({ account: mine }), device({ account: mine }), undefined, incoming), true);
  assert.equal(mayProceed('same', device({ account: mine }), device({ account: { ...mine, pqSeed: '44'.repeat(32) } }), undefined, incoming), false);
});

// The app's account module, against a localStorage in memory; its `@core/` imports point at src/.
registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier.startsWith('@core/') ? nextResolve(new URL(`../src/${specifier.slice(6)}`, import.meta.url).href, context) : nextResolve(specifier, context);
  },
});
const store = new Map<string, string>();
/** `fail` makes every write throw, as full or blocked storage does; `set` runs after each write. */
/** `removes`: how many removals succeed before every further one throws. */
const hooks: { fail?: boolean; set?: () => void; removes?: number } = {};
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem(k: string, v: string) {
      if (hooks.fail) throw new Error('QuotaExceededError');
      store.set(k, String(v));
      hooks.set?.();
    },
    removeItem(k: string) {
      if (hooks.removes !== undefined && hooks.removes-- <= 0) throw new Error('SecurityError');
      store.delete(k);
    },
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  },
});
interface AccountModule {
  loadOrCreateAccount(): { account: { pubkey: string; nostrKey: Uint8Array }; isNew: boolean };
  isUsed(pubkey: string): boolean;
  backupCode(account: { nostrKey: Uint8Array }): string;
  restoreAccount(code: string): { pubkey: string };
  leafDevice(balance?: (address: string) => Promise<WalletState>): LeafDevice;
}
// Imported by URL so the root typecheck doesn't follow the app's path aliases.
const app: AccountModule = await import(new URL('../app/src/lib/account.ts', import.meta.url).href);
const storage: { markUsed(): void } = await import(new URL('../app/src/lib/storage.ts', import.meta.url).href);
const used = () => store.get('fairground.used');
const code = (account: DeviceAccount, name: string) => `fairground:${nsecEncode(hexToBytes(vec(name)))}:${account.pqSeed}`;
/** Another tab of the app restores `other` (or `third`): a used account. */
const restoreOther = () => app.restoreAccount(code(other, 'C1 nostr R1 gen0'));
const restoreThird = () => app.restoreAccount(code(third, 'C1 nostr R1 gen1'));

test('a silently created account is unused until it shows its backup code', () => {
  store.clear();
  const { account, isNew } = app.loadOrCreateAccount();
  assert.ok(isNew);
  assert.equal(app.isUsed(account.pubkey), false);
  assert.equal(app.loadOrCreateAccount().isNew, false);
  assert.equal(app.isUsed(account.pubkey), false, 'loading it again changes nothing');
  storage.markUsed(); // You.tsx: the click that shows the backup code
  assert.equal(app.isUsed(account.pubkey), true);
});

test('backupCode comes from the account in memory, never from a seed read back from storage, and writes nothing', () => {
  store.clear();
  const { account } = app.loadOrCreateAccount();
  const { pqSeed } = JSON.parse(store.get('fairground.account')!) as { pqSeed: string };
  app.restoreAccount(`fairground:${nsecEncode(account.nostrKey)}:${'55'.repeat(32)}`); // another tab: same key, another seed
  const before = new Map(store);
  assert.equal(app.backupCode(account), `fairground:${nsecEncode(account.nostrKey)}:${pqSeed}`);
  assert.deepEqual(store, before);
});

test('You: the click that shows the backup code marks the account used; showing it writes nothing', () => {
  const you = readFileSync(new URL('../app/src/screens/You.tsx', import.meta.url), 'utf8');
  assert.match(you, /onClick=\{\(\) => \{ markUsed\(\); setShowBackup\(true\); \}\}>Show backup code</);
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
  const here = app.leafDevice();
  assert.equal(here.store(hexToBytes(C1), hexToBytes(C4)), true);
  assert.equal(used(), '"1"');
  assert.deepEqual(here.read(), { account: mine, used: true, vault: false });
});

// The /leaf/ page's flow (`startLeafReceiver`) in a fake window, over the app's real storage code and a fake wallet node.
type Listener = (event: { origin?: string; source?: unknown; data?: unknown }) => void;
type Offer = Extract<LeafView, { at: 'offer' }>;
const settle = () => new Promise((resolve) => setImmediate(resolve));

function leafPage({ opener = true, device = (real: LeafDevice) => real }: { opener?: boolean; device?: (real: LeafDevice) => LeafDevice } = {}) {
  const posted: { message: Record<string, unknown>; origin: string }[] = [];
  const parent = opener ? { postMessage: (message: unknown, origin: string) => void posted.push({ message: message as Record<string, unknown>, origin }) } : null;
  const listeners = { message: new Set<Listener>(), storage: new Set<Listener>() };
  const wallets = new Map<string, { resolve(state: WalletState): void; reject(error: Error): void }>();
  const balance = (address: string) => new Promise<WalletState>((resolve, reject) => void wallets.set(address, { resolve, reject }));
  const page = { closed: 0, navigated: 0 };
  const receiver = startLeafReceiver({
    opener: parent,
    listen(type, listener) {
      listeners[type].add(listener);
      return () => void listeners[type].delete(listener);
    },
    close: () => void page.closed++,
    navigate: () => void page.navigated++,
  }, device(app.leafDevice(balance)));
  return {
    receiver, posted, page, parent,
    act: receiver.act,
    view: () => receiver.view(),
    listening: () => listeners.message.size + listeners.storage.size,
    /** A message event, from the opener unless another source (even undefined) is given. */
    send(data: unknown, origin = ACCOUNT_ORIGIN, ...from: unknown[]) {
      const source = from.length ? from[0] : parent;
      listeners.message.forEach((listener) => listener({ origin, source, data }));
    },
    storageEvent: () => listeners.storage.forEach((listener) => listener({})),
    /** The node answers for `address`: a balance, or an error. */
    async wallet(address: string, algo: bigint | Error) {
      const read = wallets.get(address);
      assert.ok(read, `the page asked for ${address}`);
      if (algo instanceof Error) read.reject(algo);
      else read.resolve({ ...wallet(algo), address });
      await settle();
    },
    results() {
      const out = posted.filter((p) => p.message.type === 'evolve-leaf:result');
      for (const p of out) assert.equal(p.origin, ACCOUNT_ORIGIN);
      return out.map((p) => p.message);
    },
  };
}
const offer = (page: ReturnType<typeof leafPage>): Offer => {
  const view = page.view();
  assert.equal(view.at, 'offer');
  return view as Offer;
};
const localAccount = (page: ReturnType<typeof leafPage>): DeviceAccount => {
  const { account } = offer(page).device;
  assert.equal(typeof account, 'object');
  return account as DeviceAccount;
};
const result = (status: string, error: string | null, patch: Record<string, unknown> = {}) =>
  ({ type: 'evolve-leaf:result', v: 1, id: ID, app: 'fairground', gen: 0, status, pubkey: C3, claim: null, error, ...patch });
const storedPubkey = () => {
  const { account } = app.leafDevice().read();
  return typeof account === 'object' ? account.pubkey : account;
};

test('leaf page: without an opener it listens to nothing and says nothing', () => {
  const page = leafPage({ opener: false });
  assert.deepEqual(page.view(), { at: 'no-opener' });
  assert.equal(page.listening(), 0);
});

test('leaf page (source check): hello goes to the account origin; only the opener at that origin is heard', () => {
  store.clear();
  const page = leafPage();
  assert.deepEqual(page.posted, [{ message: { type: 'evolve-leaf:hello', v: 1, app: 'fairground' }, origin: ACCOUNT_ORIGIN }]);
  page.send(message(), 'https://evil.example');
  page.send(message(), `${ACCOUNT_ORIGIN}.evil.example`);
  page.send(message(), 'null');
  for (const source of [{}, null, undefined, { postMessage: page.parent!.postMessage }]) page.send(message(), ACCOUNT_ORIGIN, source);
  assert.deepEqual(page.view(), { at: 'waiting' });
  page.send(message());
  assert.equal(offer(page).decision, 'store');
});

test('leaf page (taken): only the first valid message counts; later ones, even a mismatch, are not answered', () => {
  store.clear();
  const page = leafPage();
  page.send({ type: 'evolve-leaf' });
  assert.deepEqual(page.view(), { at: 'waiting' }, 'an invalid message is not taken');
  page.send(message());
  const first = page.view();
  page.send(message({ id: 'f'.repeat(32) }));
  page.send(message({ expect: { pubkey: other.pubkey } }));
  assert.equal(page.view(), first);
  assert.deepEqual(page.results(), []);
  page.act('store');
  assert.deepEqual(page.results(), [result('created', null)]);
});

test('leaf page: keys for another account get one mismatch reply, and nothing is stored', () => {
  store.clear();
  const page = leafPage();
  page.send(message({ expect: { pubkey: other.pubkey } }));
  assert.deepEqual(page.results(), [result('error', 'mismatch', { pubkey: other.pubkey })]);
  page.send(message());
  assert.equal(page.results().length, 1);
  assert.equal(store.size, 0);
  assert.equal(page.listening(), 0);
});

test('leaf page: with no account here, Sign in stores the keys, replies once and goes to the app', () => {
  for (const [op, status] of [['ensure', 'created'], ['signin', 'signed-in']]) {
    store.clear();
    const page = leafPage();
    page.send(message({ op }));
    assert.equal(offer(page).decision, 'store');
    page.act('store');
    assert.deepEqual(page.results(), [result(status, null)]);
    assert.deepEqual(app.leafDevice().read(), { account: mine, used: true, vault: false });
    assert.equal(page.page.navigated, 1);
    assert.equal(page.listening(), 0);
    assert.deepEqual(page.view(), { at: 'done', error: null });
  }
});

test('leaf page (finished): one reply, whatever is clicked while it is written and sent, or after', () => {
  store.clear();
  const page = leafPage();
  page.send(message());
  hooks.set = () => page.act('cancel');
  const post = page.parent!.postMessage;
  page.parent!.postMessage = (m, origin) => {
    post(m, origin);
    page.act('cancel');
    page.act('store');
  };
  page.act('store');
  hooks.set = undefined;
  for (const action of ['store', 'cancel', 'keep', 'same'] as const) page.act(action);
  assert.deepEqual(page.results(), [result('created', null)]);
  assert.equal(page.page.navigated, 1);
});

test('storage refusing the write: storage-failed when this device had no account, kept-existing when its own is intact', async () => {
  store.clear();
  let page = leafPage();
  page.send(message());
  hooks.fail = true;
  page.act('store');
  hooks.fail = false;
  assert.deepEqual(page.results(), [result('error', 'storage-failed')]);
  assert.equal(store.size, 0);

  store.clear();
  app.loadOrCreateAccount();
  const before = new Map(store);
  page = leafPage();
  page.send(message());
  await page.wallet(localAccount(page).wallet, 0n);
  hooks.fail = true;
  page.act('replace');
  hooks.fail = false;
  assert.deepEqual(page.results(), [result('error', 'kept-existing')]);
  assert.deepEqual(store, before);
});

test('leaf page: keep and cancel write nothing; the same account is just signed in', () => {
  store.clear();
  restoreOther();
  const before = new Map(store);
  let page = leafPage();
  page.send(message());
  page.act('keep');
  assert.deepEqual(page.results(), [result('error', 'kept-existing')]);
  assert.deepEqual(store, before);
  page = leafPage();
  page.send(message());
  page.act('cancel');
  assert.deepEqual(page.results(), [result('cancelled', null)]);
  assert.deepEqual(store, before);

  store.clear();
  app.restoreAccount(`fairground:${nsecEncode(hexToBytes(C1))}:${C4}`);
  page = leafPage();
  page.send(message());
  assert.equal(offer(page).decision, 'same');
  page.act('same');
  assert.deepEqual(page.results(), [result('signed-in', null)]);
});

test('after Cancel or a mismatch, a device without an account closes the window instead of opening the app', () => {
  store.clear();
  let page = leafPage();
  page.send(message());
  page.act('cancel');
  assert.deepEqual(page.page, { closed: 1, navigated: 0 });
  page = leafPage();
  page.send(message({ expect: { pubkey: other.pubkey } }));
  assert.deepEqual(page.page, { closed: 1, navigated: 0 });
  assert.equal(store.size, 0, 'the app never ran, so it made no account');

  restoreOther();
  page = leafPage();
  page.send(message());
  page.act('cancel');
  assert.deepEqual(page.page, { closed: 0, navigated: 1 }, 'a device with its own account goes to the app');
});

test('leaf page: an unused account with an empty wallet is replaced after one click', async () => {
  store.clear();
  const { account } = app.loadOrCreateAccount();
  const page = leafPage();
  page.send(message());
  const here = localAccount(page);
  assert.equal(here.pubkey, account.pubkey);
  await page.wallet(offer(page).incoming.wallet, 0n);
  await page.wallet(here.wallet, 0n);
  assert.equal(offer(page).decision, 'replace');
  page.act('replace');
  assert.deepEqual(page.results(), [result('created', null)]);
  assert.equal(storedPubkey(), C3);
});

test('leaf page: an unused account shows Checking, with nothing to replace it, until its wallet is read', async () => {
  store.clear();
  app.loadOrCreateAccount();
  const page = leafPage();
  page.send(message());
  assert.equal(offer(page).decision, 'checking');
  for (const action of ['replace', 'ask-erase', 'erase', 'store', 'same'] as const) page.act(action);
  assert.deepEqual(page.results(), []);
  assert.equal(offer(page).confirm, undefined);
  await page.wallet(offer(page).incoming.wallet, 0n);
  assert.equal(offer(page).decision, 'checking', "the Evolve account's wallet doesn't settle it");
  await page.wallet(localAccount(page).wallet, 0n);
  assert.equal(offer(page).decision, 'replace');
});

test('leaf page: a funded wallet marks the account used and keeps it; an unread one keeps it', async () => {
  store.clear();
  app.loadOrCreateAccount();
  let page = leafPage();
  page.send(message());
  await page.wallet(localAccount(page).wallet, 5n);
  assert.equal(offer(page).decision, 'keep');
  assert.equal(offer(page).device.used, true);
  assert.equal(offer(page).changed, false, "the page's own mark is not a change from elsewhere");
  assert.equal(used(), '"1"');

  store.clear();
  app.loadOrCreateAccount();
  page = leafPage();
  page.send(message());
  await page.wallet(localAccount(page).wallet, new Error('no node answered'));
  assert.equal(offer(page).decision, 'keep');
  assert.equal(used(), undefined);
  page.act('replace');
  assert.deepEqual(page.results(), [], 'no replace without an empty wallet');
});

test('re-check at the click: nothing is written when another tab changed the account after it was shown', async () => {
  store.clear();
  app.loadOrCreateAccount();
  const page = leafPage();
  page.send(message());
  await page.wallet(localAccount(page).wallet, 0n);
  assert.equal(offer(page).decision, 'replace');
  restoreOther();
  const before = new Map(store);
  page.act('replace');
  assert.deepEqual(store, before, "the other tab's account stays");
  assert.deepEqual(page.results(), []);
  assert.equal(offer(page).changed, true);
  assert.equal(localAccount(page).pubkey, other.pubkey);
  assert.equal(offer(page).decision, 'keep');
});

test('re-check at the click: nothing is written when the account was used, or a username signed in, since', async () => {
  for (const since of [() => storage.markUsed(), () => store.set('fairground.session', '{}')]) {
    store.clear();
    app.loadOrCreateAccount();
    const page = leafPage();
    page.send(message());
    await page.wallet(localAccount(page).wallet, 0n);
    assert.equal(offer(page).decision, 'replace');
    since();
    const before = store.get('fairground.account');
    page.act('replace');
    assert.equal(store.get('fairground.account'), before);
    assert.deepEqual(page.results(), []);
    assert.equal(offer(page).changed, true);
    assert.notEqual(offer(page).decision, 'replace');
  }
});

test('storage event: a change in another tab is shown at once and closes an open second confirmation', () => {
  store.clear();
  restoreOther();
  const page = leafPage();
  page.send(message());
  const shown = page.view();
  page.storageEvent();
  assert.equal(page.view(), shown, 'nothing changed, nothing to show');
  page.act('ask-erase');
  assert.ok(offer(page).confirm);
  restoreThird();
  page.storageEvent();
  assert.equal(offer(page).confirm, undefined);
  assert.equal(offer(page).changed, true);
  assert.equal(localAccount(page).pubkey, third.pubkey);
});

test('confirm flow: a used account is replaced only after the second confirmation', () => {
  store.clear();
  restoreOther();
  const page = leafPage();
  page.send(message());
  assert.equal(offer(page).decision, 'keep');
  page.act('replace');
  page.act('erase');
  assert.deepEqual(page.results(), [], 'neither replace nor erase without the second confirmation');
  assert.equal(storedPubkey(), other.pubkey);
  page.act('ask-erase');
  assert.ok(offer(page).confirm);
  assert.deepEqual(page.results(), []);
  page.receiver.saved(true);
  page.act('erase');
  assert.deepEqual(page.results(), [result('created', null)]);
  assert.equal(storedPubkey(), C3);
});

test("confirm flow: the old account's backup code is shown, and Erase waits for the tick that it was saved", async () => {
  store.clear();
  restoreOther();
  let page = leafPage();
  page.send(message());
  page.receiver.saved(true);
  assert.equal(offer(page).confirm, undefined, 'no tick before the second confirmation');
  page.act('ask-erase');
  assert.deepEqual(offer(page).confirm, { code: code(other, 'C1 nostr R1 gen0'), saved: false });
  page.act('erase');
  page.receiver.saved(true);
  page.receiver.saved(false);
  page.act('erase');
  assert.deepEqual(page.results(), []);
  assert.equal(storedPubkey(), other.pubkey);
  page.receiver.saved(true);
  page.act('erase');
  assert.deepEqual(page.results(), [result('created', null)]);

  // Showing the code is using the account: one never used before counts as used from then on.
  store.clear();
  app.loadOrCreateAccount();
  page = leafPage();
  page.send(message());
  await page.wallet(localAccount(page).wallet, new Error('no node answered'));
  assert.equal(offer(page).device.used, false);
  page.act('ask-erase');
  assert.match(offer(page).confirm?.code ?? '', /^fairground:nsec1[a-z0-9]+:[0-9a-f]{64}$/);
  assert.equal(used(), '"1"');
  assert.equal(offer(page).device.used, true);
  assert.equal(offer(page).changed, false);
});

test("erase clears this device's other Fairground data, as signing out does", () => {
  store.clear();
  restoreOther();
  store.set('fairground.payTo', '"SOMEADDRESS"');
  store.set('fairground.settings', '{"theme":"dark"}');
  store.set('another-app.data', 'kept');
  const page = leafPage();
  page.send(message());
  page.act('ask-erase');
  page.receiver.saved(true);
  page.act('erase');
  assert.deepEqual(page.results(), [result('created', null)]);
  assert.deepEqual([...store.keys()].sort(), ['another-app.data', 'fairground.account', 'fairground.used']);
  assert.equal(storedPubkey(), C3);
});

test('erase keeps an account at every step: when the new keys are refused, the old account is still there', () => {
  store.clear();
  restoreOther();
  store.set('fairground.payTo', '"SOMEADDRESS"');
  store.set('another-app.data', 'kept');
  const old = store.get('fairground.account');
  const page = leafPage();
  page.send(message());
  page.act('ask-erase');
  page.receiver.saved(true);
  hooks.fail = true;
  page.act('erase');
  hooks.fail = false;
  assert.deepEqual(page.results(), [result('error', 'storage-failed')]);
  assert.equal(store.get('fairground.account'), old);
  assert.deepEqual([...store.keys()].sort(), ['another-app.data', 'fairground.account']);
  assert.deepEqual(page.page, { closed: 0, navigated: 1 }, 'the device still has its account, so the app opens with it');
});

test('a wipe that stops halfway stores nothing: the old account stays, and no new keys sit beside its data', () => {
  store.clear();
  restoreOther();
  store.set('fairground.payTo', '"SOMEADDRESS"');
  store.set('fairground.settings', '{}');
  const old = store.get('fairground.account');
  const page = leafPage();
  page.send(message());
  page.act('ask-erase');
  page.receiver.saved(true);
  hooks.removes = 1;
  page.act('erase');
  hooks.removes = undefined;
  assert.deepEqual(page.results(), [result('error', 'storage-failed')]);
  assert.equal(store.get('fairground.account'), old);
  assert.deepEqual([...store.keys()].filter((k) => k !== 'fairground.account').sort(), ['fairground.settings', 'fairground.used'], 'what the wipe left');
  assert.ok(![...store.values()].some((value) => value.includes(C1)), 'the new keys are nowhere on the device');
});

test('a write that throws replies storage-failed once and says so; the page never sits stuck', () => {
  store.clear();
  const page = leafPage({ device: (real) => ({ ...real, store: () => { throw new Error('QuotaExceededError'); } }) });
  page.send(message());
  page.act('store');
  for (const action of ['store', 'cancel', 'keep'] as const) page.act(action);
  assert.deepEqual(page.results(), [result('error', 'storage-failed')]);
  assert.deepEqual(page.view(), { at: 'done', error: 'storage-failed' });
  assert.equal(page.listening(), 0);
  assert.deepEqual(page.page, { closed: 1, navigated: 0 });
});

test('confirm flow: the second confirmation erases only the account it showed', () => {
  store.clear();
  restoreOther();
  const page = leafPage();
  page.send(message());
  page.act('ask-erase');
  page.receiver.saved(true);
  restoreThird();
  page.act('erase');
  assert.deepEqual(page.results(), []);
  assert.equal(storedPubkey(), third.pubkey);
  assert.equal(offer(page).confirm, undefined);
  assert.equal(offer(page).changed, true);
});

test('a username sign-in here is never replaced from the page', async () => {
  store.clear();
  app.loadOrCreateAccount();
  store.set('fairground.session', '{}');
  const page = leafPage();
  page.send(message());
  await page.wallet(localAccount(page).wallet, 0n);
  assert.equal(offer(page).decision, 'vault');
  for (const action of ['store', 'replace', 'ask-erase', 'erase', 'same'] as const) page.act(action);
  assert.deepEqual(page.results(), []);
  page.act('keep');
  assert.deepEqual(page.results(), [result('error', 'kept-existing')]);
});

test('corrupt account data is unreadable, not missing, and nothing is written over it', () => {
  for (const raw of [
    '{"nostrKey":"ab', 'null', '"x"', '{}', JSON.stringify({ nostrKey: C1 }), JSON.stringify({ nostrKey: C1, pqSeed: 'zz' }),
    JSON.stringify({ nostrKey: '00'.repeat(32), pqSeed: C4 }), JSON.stringify({ nostrKey: [C1], pqSeed: C4 }),
  ]) {
    store.clear();
    store.set('fairground.account', raw);
    assert.deepEqual(app.leafDevice().read(), { account: 'unreadable', used: true, vault: false }, raw);
    const page = leafPage();
    page.send(message());
    assert.equal(offer(page).decision, 'unreadable');
    for (const action of ['store', 'replace', 'ask-erase', 'erase', 'same'] as const) page.act(action);
    assert.deepEqual(page.results(), []);
    assert.equal(store.get('fairground.account'), raw);
    page.act('keep');
    assert.deepEqual(page.results(), [result('error', 'kept-existing')]);
  }
});

test('a username session or used flag that is not valid JSON still counts', () => {
  store.clear();
  const { account } = app.loadOrCreateAccount();
  store.set('fairground.session', '{"user');
  assert.equal(app.leafDevice().read().vault, true);
  store.delete('fairground.session');
  store.set('fairground.used', 'yes');
  assert.equal(app.isUsed(account.pubkey), true);
  assert.equal(app.leafDevice().read().used, true);
});

test('the leaf files use plain keyboard characters', () => {
  for (const file of ['../src/leaf.ts', '../app/src/leaf.tsx', '../app/leaf/index.html', './leaf.test.ts']) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /[^\t\n\x20-\x7e]/, file);
  }
});

test("the leaf page passes the site's page check (title, description, canonical, one h1) and stays out of search", () => {
  const html = readFileSync(new URL('../app/leaf/index.html', import.meta.url), 'utf8');
  assert.match(html, /<title>[^<]+<\/title>/);
  assert.match(html, /<meta name="description" content="[^"]+">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.evolvetech\.dev\/play\/fairground\/leaf\/">/);
  assert.equal(html.match(/<h1[ >]/g)?.length, 1);
  assert.match(html, /<div id="root"><h1>/, 'inside the root, so the page replaces it with its own');
  assert.match(html, /<meta name="robots" content="noindex">/);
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
  const flow = readFileSync(new URL('../src/leaf.ts', import.meta.url), 'utf8');
  assert.equal(flow.match(/\.postMessage\(/g)?.length, 2);
  assert.equal(flow.match(/\.postMessage\([^;]*, account\);/g)?.length, 2, 'hello and result, both to `account` only');
  const page = readFileSync(new URL('src/leaf.tsx', appDir), 'utf8');
  assert.match(page, /startLeafReceiver\(\{[^]*\}, leafDevice\(\), ACCOUNT\);/);
  assert.doesNotMatch(page, /postMessage|innerHTML|console\.|localStorage|nsecEncode|backupCode|['"]\*['"]/);
});
