/**
 * The `/leaf/` page: the Evolve account page hands this device its Fairground keys (Evolve account spec 3.2). Its own
 * page, so the app itself never runs here.
 *
 * Inert until that page exists: it listens only to ACCOUNT, and only to the window that opened it; nothing links here.
 * It shows public keys and wallet addresses, never a secret key, and logs nothing.
 */
import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ACCOUNT_ORIGIN, accountOrigin, checkLeafMessage, conflict, leafIdentity, LEAF_APP, type LeafIdentity, type LeafRequest } from '@core/leaf.ts';
import { walletState, type WalletState } from '@core/walletkey.ts';
import { isUsed, storedAccount, storeLeafAccount } from './lib/account.ts';
import { balance } from './lib/format.ts';
import { load, markUsed } from './lib/storage.ts';
import './styles.css';

/**
 * Fixed when the app is built: a development build (`import.meta.env.DEV`) may name a loopback account page in
 * `VITE_LEAF_ACCOUNT_ORIGIN` for local end-to-end tests; a release build compiles to ACCOUNT_ORIGIN alone.
 */
const ACCOUNT = import.meta.env.DEV ? accountOrigin(import.meta.env.VITE_LEAF_ACCOUNT_ORIGIN) : ACCOUNT_ORIGIN;
const opener = window.opener as Window | null;

type Status = 'created' | 'signed-in' | 'cancelled' | 'error';

/** Replies to the account page, then leaves for the app. */
function finish(request: Pick<LeafRequest, 'id' | 'gen' | 'pubkey'>, status: Status, error: 'kept-existing' | 'mismatch' | null): void {
  const { id, gen, pubkey } = request;
  opener?.postMessage({ type: 'evolve-leaf:result', v: 1, id, app: LEAF_APP, gen, status, pubkey, claim: null, error }, ACCOUNT);
  location.replace(new URL('../', location.href).href);
}

interface Offer {
  request: LeafRequest;
  incoming: LeafIdentity;
  /** The account this device holds now, with its post-quantum seed as stored. */
  local?: LeafIdentity & { pqSeed: string };
  /** This device holds account data that can't be read: it is left alone. */
  unreadable: boolean;
  used: boolean;
  vault: boolean;
}

function offer(request: LeafRequest): Offer {
  // `session` is where vaultSync.ts keeps a username sign-in.
  const base = { request, incoming: leafIdentity(request.nostrKey), unreadable: false, used: false, vault: load<unknown>('session', null) !== null };
  try {
    const stored = storedAccount();
    if (!stored) return base;
    try {
      const local = { ...leafIdentity(stored.nostrKey), pqSeed: stored.pqSeed };
      return { ...base, local, used: isUsed(local.pubkey) };
    } finally {
      stored.nostrKey.fill(0);
    }
  } catch {
    return { ...base, unreadable: true };
  }
}

type Balance = WalletState | 'unavailable' | undefined;

const algos = (micro: bigint): string => (Number(micro) / 1e6).toString();

function Identity({ title, who, wallet }: { title: string; who: LeafIdentity; wallet: Balance }) {
  return (
    <div className="card stack">
      <strong>{title}</strong>
      <div><span className="tiny muted">Public key</span><p className="mono">{who.npub}</p></div>
      <div><span className="tiny muted">Wallet address</span><p className="mono">{who.wallet}</p></div>
      <span className="small">
        {wallet === undefined ? 'Checking the wallet…' : wallet === 'unavailable' ? 'The wallet balance could not be checked.'
          : `Wallet: ${balance(wallet.usdc)} in digital dollars, ${algos(wallet.algo)} ALGO`}
      </span>
    </div>
  );
}

const Page = ({ children }: { children: ReactNode }) => (
  <div className="app">
    <header className="topbar"><h1>Fairground</h1></header>
    <div className="page">{children}</div>
  </div>
);

let greeted = false;

function Leaf() {
  const [current, setCurrent] = useState<Offer>();
  const [wallets, setWallets] = useState<{ local?: Balance; incoming?: Balance }>({});
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!opener) return;
    let taken = false;
    const onMessage = (e: MessageEvent) => {
      if (taken) return;
      const check = checkLeafMessage(e.origin, e.source !== null && e.source === opener, e.data, ACCOUNT);
      if (check.kind === 'ignore') return;
      taken = true;
      if (check.kind === 'mismatch') finish(check, 'error', 'mismatch');
      else setCurrent(offer(check.request));
    };
    addEventListener('message', onMessage);
    if (!greeted) {
      greeted = true;
      opener.postMessage({ type: 'evolve-leaf:hello', v: 1, app: LEAF_APP }, ACCOUNT);
    }
    return () => removeEventListener('message', onMessage);
  }, []);

  // Balances, for both accounts; a funded wallet here also counts as used.
  useEffect(() => {
    if (!current) return;
    const read = (address: string, side: 'local' | 'incoming') =>
      walletState(address, undefined, (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) })).then(
        (state) => {
          if (side === 'local' && state.algo > 0n) markUsed();
          setWallets((w) => ({ ...w, [side]: state }));
        },
        () => setWallets((w) => ({ ...w, [side]: 'unavailable' })),
      );
    if (current.local) void read(current.local.wallet, 'local');
    void read(current.incoming.wallet, 'incoming');
  }, [current]);

  if (!opener) return <Page><p>Open this from your Evolve account page.</p></Page>;
  if (!current) return <Page><p className="muted">Waiting for your Evolve account page…</p></Page>;

  const { request, incoming, local } = current;
  const done = (status: Status, error: 'kept-existing' | null = null) => {
    request.nostrKey.fill(0);
    request.pqSeed.fill(0);
    finish(request, status, error);
  };
  const store = () => {
    const ok = storeLeafAccount(request.nostrKey, request.pqSeed);
    if (ok) done(request.op === 'ensure' ? 'created' : 'signed-in');
    else done('error', 'kept-existing');
  };
  const keep = () => done('error', 'kept-existing');
  const decision = current.unreadable ? 'unreadable' : conflict({
    account: local && { pubkey: local.pubkey, pqSeed: local.pqSeed },
    used: current.used,
    vault: current.vault,
    wallet: typeof wallets.local === 'object' ? wallets.local : undefined,
  }, request);

  const evolve = <Identity title="Your Evolve account's Fairground account" who={incoming} wallet={wallets.incoming} />;
  const here = local && decision !== 'same' && <Identity title="The account on this device now" who={local} wallet={wallets.local} />;

  // The second confirmation a used account needs before it is replaced.
  if (confirming && decision === 'keep') return (
    <Page>
      {here}
      {evolve}
      <p><strong>Erase this device's account and use your Evolve account's instead?</strong></p>
      <p className="small">Its keys are deleted from this device. Without its backup code, that account and any money in
        its wallet, or sent to it later, can't be recovered. To save the code first, keep this account, then open
        Fairground: You, Account and sign-in, Show backup code.</p>
      <button type="button" className="btn primary block" onClick={keep}>Keep this device's account</button>
      <button type="button" className="btn block" onClick={store}>Erase it and use my Evolve account</button>
    </Page>
  );

  return (
    <Page>
      {decision === 'same' ? <p>This device already uses this account.</p>
        : <p>Your Evolve account page asks to sign this device in to Fairground with this account.</p>}
      {evolve}
      {here}
      {decision === 'store' && (
        <>
          <button type="button" className="btn primary block" onClick={store}>Sign in</button>
          <button type="button" className="btn block" onClick={() => done('cancelled')}>Cancel</button>
        </>
      )}
      {decision === 'same' && <button type="button" className="btn primary block" onClick={() => (markUsed(), done('signed-in'))}>Done</button>}
      {decision === 'replace' && (
        <>
          <p className="small">The account on this device was made automatically and hasn't been used: no backup code shown,
            nothing posted or saved, and an empty wallet. It will be replaced.</p>
          <button type="button" className="btn primary block" onClick={store}>Replace it and sign in</button>
          <button type="button" className="btn block" onClick={() => done('cancelled')}>Cancel</button>
        </>
      )}
      {decision === 'keep' && (
        <>
          <p className="small">This device's account is kept: it has been used, or its wallet may hold money.</p>
          <button type="button" className="btn primary block" onClick={keep}>Keep this device's account</button>
          <button type="button" className="btn block" onClick={() => setConfirming(true)}>Replace it…</button>
        </>
      )}
      {decision === 'vault' && (
        <>
          <p className="small">This device is signed in to Fairground with a username, so its account is kept: replacing it
            would also replace the account saved under that username. To use your Evolve account here, sign out of this
            device first (Fairground: You, Account and sign-in), then try again.</p>
          <button type="button" className="btn primary block" onClick={keep}>OK</button>
        </>
      )}
      {decision === 'pq' && (
        <>
          <p className="small">This device uses this account with a different post-quantum key, so nothing is changed:
            using both would give the account two competing keys.</p>
          <button type="button" className="btn primary block" onClick={keep}>OK</button>
        </>
      )}
      {decision === 'unreadable' && (
        <>
          <p className="small">This device's Fairground data could not be read, so nothing is changed.</p>
          <button type="button" className="btn primary block" onClick={keep}>OK</button>
        </>
      )}
    </Page>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Leaf />
  </StrictMode>,
);
