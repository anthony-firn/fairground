/**
 * The `/leaf/` page: the Evolve account page hands this device its Fairground keys (Evolve account spec 3.2). Its own
 * page, so the app itself never runs here. The flow lives in src/leaf.ts (`startLeafReceiver`); this only shows it.
 *
 * Inert until that page exists: it listens only to ACCOUNT, and only to the window that opened it; nothing links here.
 * It shows public keys and wallet addresses. The one secret it shows is the backup code of this device's own account,
 * in the second confirmation before that account is erased, so it can be saved first. It logs nothing.
 */
import { StrictMode, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ACCOUNT_ORIGIN, accountOrigin, startLeafReceiver, type Balance, type LeafIdentity } from '@core/leaf.ts';
import { leafDevice } from './lib/account.ts';
import { balance } from './lib/format.ts';
import './styles.css';

/**
 * Fixed when the app is built: a development build (`import.meta.env.DEV`) may name a loopback account page in
 * `VITE_LEAF_ACCOUNT_ORIGIN` for local end-to-end tests; a release build compiles to ACCOUNT_ORIGIN alone.
 */
const ACCOUNT = import.meta.env.DEV ? accountOrigin(import.meta.env.VITE_LEAF_ACCOUNT_ORIGIN) : ACCOUNT_ORIGIN;

const receiver = startLeafReceiver({
  opener: window.opener as Window | null,
  listen(type, listener) {
    const handle = (e: Event) => listener(e instanceof MessageEvent ? e : {});
    addEventListener(type, handle);
    return () => removeEventListener(type, handle);
  },
  close: () => window.close(),
  navigate: () => location.replace(new URL('../', location.href).href),
}, leafDevice(), ACCOUNT);

const algos = (micro: bigint): string => (Number(micro) / 1e6).toString();

function Identity({ title, who, wallet }: { title: string; who: LeafIdentity; wallet: Balance }) {
  return (
    <div className="card stack">
      <strong>{title}</strong>
      <div><span className="tiny muted">Public key</span><p className="mono">{who.npub}</p></div>
      <div><span className="tiny muted">Wallet address</span><p className="mono">{who.wallet}</p></div>
      <span className="small">
        {wallet === undefined ? 'Checking the wallet...' : wallet === 'unavailable' ? 'The wallet balance could not be checked.'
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

function Leaf() {
  const view = useSyncExternalStore(receiver.subscribe, receiver.view);
  if (view.at === 'no-opener') return <Page><p>Open this from your Evolve account page.</p></Page>;
  if (view.at === 'waiting') return <Page><p className="muted">Waiting for your Evolve account page...</p></Page>;
  if (view.at === 'done') {
    const said = view.error === 'storage-failed' ? "This device couldn't save the account." : 'Done.';
    return <Page><p>{said} You can close this window.</p></Page>;
  }

  const { incoming, device, wallets, decision, changed, confirm } = view;
  const act = receiver.act;
  const local = typeof device.account === 'object' ? device.account : undefined;
  const evolve = <Identity title="Your Evolve account's Fairground account" who={incoming} wallet={wallets.incoming} />;
  const here = local && decision !== 'same' && <Identity title="The account on this device now" who={local} wallet={wallets.local} />;
  const notice = changed && <p className="small bad" role="alert">This device's account changed since this page opened. Check it again.</p>;

  if (confirm) return (
    <Page>
      {here}
      {evolve}
      <p><strong>Erase this device's account and use your Evolve account's instead?</strong></p>
      <p className="small">Its keys, and everything else Fairground keeps on this device, are deleted, as signing out
        does. Without its backup code, that account and any money in
        its wallet, or sent to it later, can't be recovered. Save the code somewhere safe first. Anyone with it is you, so
        keep it private.</p>
      <div className="card stack">
        <span className="tiny muted">Backup code of the account on this device now</span>
        <p className="mono">{confirm.code}</p>
      </div>
      <label className="row small">
        <input type="checkbox" checked={confirm.saved} onChange={(e) => receiver.saved(e.target.checked)} />
        <span>I saved this backup code somewhere safe.</span>
      </label>
      <button type="button" className="btn primary block" onClick={() => act('keep')}>Keep this device's account</button>
      <button type="button" className="btn block" disabled={!confirm.saved} onClick={() => act('erase')}>Erase it and use my Evolve account</button>
    </Page>
  );

  return (
    <Page>
      {notice}
      {decision === 'same' ? <p>This device already uses this account.</p>
        : <p>Your Evolve account page asks to sign this device in to Fairground with this account.</p>}
      {evolve}
      {here}
      {decision === 'checking' && <p className="small muted">Checking this device's wallet...</p>}
      {decision === 'store' && (
        <>
          <button type="button" className="btn primary block" onClick={() => act('store')}>Sign in</button>
          <button type="button" className="btn block" onClick={() => act('cancel')}>Cancel</button>
        </>
      )}
      {decision === 'same' && <button type="button" className="btn primary block" onClick={() => act('same')}>Done</button>}
      {decision === 'replace' && (
        <>
          <p className="small">The account on this device was made automatically and hasn't been used: no backup code shown,
            nothing posted or saved, and an empty wallet. It will be replaced.</p>
          <button type="button" className="btn primary block" onClick={() => act('replace')}>Replace it and sign in</button>
          <button type="button" className="btn block" onClick={() => act('cancel')}>Cancel</button>
        </>
      )}
      {decision === 'keep' && (
        <>
          <p className="small">This device's account is kept: it has been used, or its wallet may hold money.</p>
          <button type="button" className="btn primary block" onClick={() => act('keep')}>Keep this device's account</button>
          <button type="button" className="btn block" onClick={() => act('ask-erase')}>Replace it...</button>
        </>
      )}
      {decision === 'vault' && (
        <>
          <p className="small">This device is signed in to Fairground with a username, so its account is kept: replacing it
            would also replace the account saved under that username. To use your Evolve account here, sign out of this
            device first (Fairground: You, Account and sign-in), then try again.</p>
          <button type="button" className="btn primary block" onClick={() => act('keep')}>OK</button>
        </>
      )}
      {decision === 'pq' && (
        <>
          <p className="small">This device uses this account with a different post-quantum key, so nothing is changed:
            using both would give the account two competing keys.</p>
          <button type="button" className="btn primary block" onClick={() => act('keep')}>OK</button>
        </>
      )}
      {decision === 'unreadable' && (
        <>
          <p className="small">This device's Fairground data could not be read, so nothing is changed.</p>
          <button type="button" className="btn primary block" onClick={() => act('keep')}>OK</button>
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
