/**
 * Fairground's side of the Evolve account page's leaf handoff (Evolve account spec 3.2): which messages the `/leaf/`
 * page accepts, what it does when this device already holds another account (the conflict rule), and the page's flow
 * (`startLeafReceiver`). The window and the storage are passed in: `app/src/leaf.tsx` gives the real ones, tests fakes.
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

/** The account this device holds, as the page shows it. */
export interface DeviceAccount extends LeafIdentity {
  /** Its post-quantum seed, hex as stored. */
  pqSeed: string;
}

/** This device as its storage holds it now. Read again at every click, before anything is written. */
export interface Device {
  account: DeviceAccount | 'none' | 'unreadable';
  /** It showed its backup code, was saved to the vault, published or saw wallet activity (account.ts `isUsed`). */
  used: boolean;
  /** Signed in with a username: the vault's next backup would replace the account in it with the new keys. */
  vault: boolean;
}

/** A wallet as read for the page: undefined while it is being read, 'unavailable' when no node answered. */
export type Balance = WalletState | 'unavailable' | undefined;

/**
 * - `checking`: an unused account whose wallet is still being read: neither kept nor replaced yet, so no button can
 *   change under the cursor when the answer comes.
 * - `store`: no account here; store the keys.
 * - `same`: this device already holds exactly this account; nothing to change.
 * - `replace`: an account this device made silently and never used, with a wallet seen empty: replaced after the
 *   confirm click.
 * - `keep`: a used account, or one whose wallet can't be shown to be empty: kept unless the user chooses to replace
 *   it and confirms a second time.
 * - `vault`: signed in with a username here; replacing would also replace the account in that vault, so it is kept.
 * - `pq`: the same Nostr key with another post-quantum key; storing would publish a second, competing key binding.
 * - `unreadable`: account data this page can't read; left as it is.
 */
export type Conflict = 'checking' | 'store' | 'same' | 'replace' | 'keep' | 'vault' | 'pq' | 'unreadable';

type Incoming = { pubkey: string; pqSeed: Uint8Array };

/** The conflict rule: an unused account may be replaced, a used one is kept by default. */
export function conflict(device: Device, wallet: Balance, incoming: Incoming): Conflict {
  const { account } = device;
  if (account === 'unreadable') return 'unreadable';
  if (account !== 'none' && account.pubkey === incoming.pubkey) return account.pqSeed === bytesToHex(incoming.pqSeed) ? 'same' : 'pq';
  if (device.vault) return 'vault';
  if (account === 'none') return 'store';
  if (device.used) return 'keep';
  if (wallet === undefined) return 'checking';
  // An account on the chain holds at least 0.1 ALGO, so none at all means the wallet was never funded.
  return wallet !== 'unavailable' && wallet.algo === 0n ? 'replace' : 'keep';
}

function sameAccount(a: Device, b: Device): boolean {
  return typeof a.account === 'string' || typeof b.account === 'string' ? a.account === b.account
    : a.account.pubkey === b.account.pubkey && a.account.pqSeed === b.account.pqSeed;
}
const sameDevice = (a: Device, b: Device) => sameAccount(a, b) && a.used === b.used && a.vault === b.vault;
const localWallet = (d: Device) => (typeof d.account === 'object' ? d.account.wallet : undefined);

/** What writes the keys, and the answer the page must have shown for it: `erase` is the second confirmation. */
export type LeafWrite = 'store' | 'replace' | 'erase' | 'same';
const NEEDS: Record<LeafWrite, Conflict> = { store: 'store', replace: 'replace', erase: 'keep', same: 'same' };

/**
 * The re-check at a click: `action` goes ahead only if the device still holds exactly what the page showed, and the
 * rule still gives the answer that offered the button. Otherwise nothing is written and the page shows the device again.
 */
export function mayProceed(action: LeafWrite, shown: Device, now: Device, wallet: Balance, incoming: Incoming): boolean {
  const need = NEEDS[action];
  return sameDevice(shown, now) && conflict(shown, wallet, incoming) === need && conflict(now, wallet, incoming) === need;
}

/** The window the `/leaf/` page runs in: `leaf.tsx` passes the real one, tests a fake. */
export interface LeafWindow {
  /** The window that opened the page, or null. */
  opener: { postMessage(message: unknown, targetOrigin: string): void } | null;
  /** Listens for `message` events, or `storage` events (another tab changed this origin's storage). */
  listen(type: 'message' | 'storage', listener: (event: { origin?: string; source?: unknown; data?: unknown }) => void): () => void;
  /** Closes the window (one the account page opened). */
  close(): void;
  /** Leaves for the app. */
  navigate(): void;
}

/** This device's storage and wallet reads (account.ts `leafDevice`). */
export interface LeafDevice {
  read(): Device;
  /** Stores the keys; true when they read back intact. */
  store(nostrKey: Uint8Array, pqSeed: Uint8Array): boolean;
  /**
   * Removes everything Fairground keeps on this device but the account itself, as signing out does. True only when it
   * reads back that nothing else is left.
   */
  wipe(): boolean;
  markUsed(): void;
  /** The backup code of `account`, only while storage holds exactly it. */
  backupCode(account: DeviceAccount): string | undefined;
  balance(address: string): Promise<WalletState>;
}

export type LeafView =
  | { at: 'no-opener' }
  | { at: 'waiting' }
  | {
    at: 'offer';
    incoming: LeafIdentity;
    device: Device;
    wallets: { local: Balance; incoming: Balance };
    decision: Conflict;
    /** The device's account, or what is known about it, changed since the page first showed it. */
    changed: boolean;
    /**
     * The second confirmation a kept account needs before it is erased: its backup code, and the tick that it was
     * saved, without which Erase does nothing.
     */
    confirm?: { code: string; saved: boolean };
  }
  | { at: 'done'; error: LeafError | null };

export type LeafAction = LeafWrite | 'keep' | 'cancel' | 'ask-erase';

export interface LeafReceiver {
  view(): LeafView;
  subscribe(listener: () => void): () => void;
  act(action: LeafAction): void;
  /** The tick in the second confirmation. */
  saved(saved: boolean): void;
}

type Status = 'created' | 'signed-in' | 'cancelled' | 'error';
/**
 * Spec 3.2's codes, and `storage-failed`, which it doesn't list: this device had no account of its own to keep, or
 * lost it, and storage refused the new keys.
 */
export type LeafError = 'kept-existing' | 'mismatch' | 'storage-failed';

/**
 * Runs the `/leaf/` page: says hello to the window that opened it, takes the first valid leaf message from `account`,
 * and writes nothing unless a click still matches what the page shows (`mayProceed`). Replies once, then leaves.
 */
export function startLeafReceiver(win: LeafWindow, device: LeafDevice, account = ACCOUNT_ORIGIN): LeafReceiver {
  const opener = win.opener;
  let view: LeafView = opener ? { at: 'waiting' } : { at: 'no-opener' };
  const listeners = new Set<() => void>();
  const show = (next: LeafView) => {
    view = next;
    listeners.forEach((l) => l());
  };
  const receiver: LeafReceiver = {
    view: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    act,
    saved(saved) {
      if (!finished && view.at === 'offer' && view.confirm) show({ ...view, confirm: { ...view.confirm, saved } });
    },
  };
  if (!opener) return receiver;

  let taken = false;
  /** Set once a reply is certain; nothing else is done after it. */
  let finished = false;
  let request: LeafRequest | undefined;
  const stops = [win.listen('message', onMessage), win.listen('storage', () => refresh(device.read(), false))];
  opener.postMessage({ type: 'evolve-leaf:hello', v: 1, app: LEAF_APP }, account);

  function onMessage(e: { origin?: string; source?: unknown; data?: unknown }) {
    if (taken) return;
    const check = checkLeafMessage(e.origin ?? '', e.source !== null && e.source === opener, e.data, account);
    if (check.kind === 'ignore') return;
    taken = true;
    if (check.kind === 'mismatch') return finish(check, 'error', 'mismatch');
    request = check.request;
    const incoming = leafIdentity(request.nostrKey);
    const now = device.read();
    show({ at: 'offer', incoming, device: now, wallets: { local: undefined, incoming: undefined }, decision: conflict(now, undefined, request), changed: false });
    readBalance('incoming', incoming.wallet);
    if (typeof now.account === 'object') readBalance('local', now.account.wallet);
  }

  function readBalance(side: 'local' | 'incoming', address: string) {
    const settle = (balance: Balance) => {
      if (view.at !== 'offer' || !request) return;
      if (address !== (side === 'incoming' ? view.incoming.wallet : localWallet(view.device))) return;
      const wallets = { ...view.wallets, [side]: balance };
      show({ ...view, wallets, decision: conflict(view.device, wallets.local, request) });
      // A funded wallet here is wallet activity: the account counts as used from now on.
      if (side === 'local' && typeof balance === 'object' && balance.algo > 0n) {
        device.markUsed();
        ownUse(device.read());
      }
    };
    device.balance(address).then(settle, () => settle('unavailable'));
  }

  /** Shows the device as its storage holds it now; `refused` when a click didn't match what was shown. */
  function refresh(now: Device, refused: boolean) {
    if (view.at !== 'offer' || !request) return;
    if (!refused && sameDevice(view.device, now)) return;
    const moved = localWallet(now) !== localWallet(view.device);
    const wallets = moved ? { ...view.wallets, local: undefined } : view.wallets;
    const changed = view.changed || !sameDevice(view.device, now);
    show({ ...view, device: now, wallets, decision: conflict(now, wallets.local, request), changed, confirm: undefined });
    const address = localWallet(now);
    if (moved && address) readBalance('local', address);
  }

  function act(action: LeafAction) {
    if (finished || view.at !== 'offer' || !request) return;
    const req = request;
    if (action === 'keep') return finish(req, 'error', 'kept-existing');
    if (action === 'cancel') return finish(req, 'cancelled', null);
    // Erase is there only in the second confirmation, and works only once its tick says the code was saved.
    if (action === 'erase' && !view.confirm?.saved) return;
    const now = device.read();
    const write = action === 'ask-erase' ? 'erase' : action;
    if (!mayProceed(write, view.device, now, view.wallets.local, req)) return refresh(now, true);
    if (action === 'ask-erase') return confirm();
    // This click writes and replies: no other click, double click or message can from here on.
    finished = true;
    if (action === 'same') {
      device.markUsed();
      return reply(req, 'signed-in', null);
    }
    let stored = false;
    try {
      // Erase takes the rest of the old account's data with it, as signing out does. Everything but the account goes
      // first, and only if all of it went are the new keys written over the old ones: the device always holds one
      // account, and never new keys beside the old account's data.
      stored = (action !== 'erase' || device.wipe()) && device.store(req.nostrKey, req.pqSeed);
    } catch {
      // A write that throws is a refused write, answered below like one.
    }
    if (stored) return reply(req, req.op === 'ensure' ? 'created' : 'signed-in', null);
    // Say "kept" only when this device's own account is still there, untouched, so never once an erase has begun.
    const kept = action !== 'erase' && typeof view.device.account === 'object' && sameAccount(view.device, device.read());
    reply(req, 'error', kept ? 'kept-existing' : 'storage-failed');
  }

  /**
   * This page just marked the shown account used: shows the flag as its own doing, without the "changed" notice, and
   * anything else that differs as a change. True when the device is otherwise as shown.
   */
  function ownUse(now: Device): boolean {
    if (view.at !== 'offer' || !request) return false;
    if (!sameDevice({ ...view.device, used: true }, now)) {
      refresh(now, true);
      return false;
    }
    show({ ...view, device: now, decision: conflict(now, view.wallets.local, request) });
    return true;
  }

  /** Shows the second confirmation with the shown account's backup code. Showing the code marks the account used. */
  function confirm() {
    if (view.at !== 'offer' || typeof view.device.account !== 'object') return;
    const code = device.backupCode(view.device.account);
    if (!code) return refresh(device.read(), true);
    device.markUsed();
    if (ownUse(device.read()) && view.at === 'offer') show({ ...view, confirm: { code, saved: false } });
  }

  function finish(about: Pick<LeafRequest, 'id' | 'gen' | 'pubkey'>, status: Status, error: LeafError | null) {
    if (finished) return;
    finished = true;
    reply(about, status, error);
  }

  /**
   * The one result message; then the keys are zeroed and the page leaves: for the app when this device holds an
   * account, otherwise the window closes, since opening the app would make it an account of its own.
   */
  function reply(about: Pick<LeafRequest, 'id' | 'gen' | 'pubkey'>, status: Status, error: LeafError | null) {
    const { id, gen, pubkey } = about;
    stops.forEach((stop) => stop());
    opener!.postMessage({ type: 'evolve-leaf:result', v: 1, id, app: LEAF_APP, gen, status, pubkey, claim: null, error }, account);
    request?.nostrKey.fill(0);
    request?.pqSeed.fill(0);
    show({ at: 'done', error });
    if (typeof device.read().account === 'object') win.navigate();
    else win.close();
  }

  return receiver;
}
