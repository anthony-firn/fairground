import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { generateSecretKey } from 'nostr-tools/pure';
import { createGateway } from '../src/gateway.ts';
import { algoToBuy, estimateExtra, extraNeedsAsking, NO_BALANCE_CEILING, passThrough } from '../src/passthrough.ts';
import { walletKeys } from '../src/wallet.ts';
import { paymentsEnabled } from '../gateway/meld-config.ts';
import { ALGOD, createFakeChain, createFakeRouter } from './fakechain.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

function setup() {
  const chain = createFakeChain();
  const router = createFakeRouter(0.1);
  const net = { algod: ALGOD, fetch: chain.fetch, router: router.api, routerFetch: router.fetch };
  const recipient = () => {
    const address = algosdk.generateAccount().addr.toString();
    chain.fund(address, 200_000n, 0n);
    return address;
  };
  return { chain, net, payer: walletKeys(generateSecretKey()), recipient };
}

test('the payer is told the estimated extra in dollars before anything is sent', async () => {
  const { net } = setup();
  const { need, extra } = await estimateExtra(5_000_000n, net);
  assert.equal(need, await algoToBuy(5_000_000n, net));
  // 3% of $5 plus about 0.24 ALGO of reserves at $0.10 is roughly $0.18 to $0.20.
  assert.ok(extra > 100_000n && extra < 400_000n, `estimated extra ${extra}`);
  const ui = read('app/src/components/PassThroughPay.tsx');
  assert.match(ui, /estimated extra is/);
  assert.match(ui, /goes to <strong>\{payee\}/);
});

test('in a split donation the extra is named as going to the development wallet', () => {
  const sheet = read('app/src/components/DonationSheet.tsx');
  assert.match(sheet, /payee=\{together\[0\]\.recipient === 'development' \? 'Anthony Firn \(Fairground development\)'/);
});

test('the wording says the wallet on this device converts and pays', () => {
  const ui = read('app/src/components/PassThroughPay.tsx');
  assert.match(ui, /That wallet converts the ALGO and pays directly/);
  assert.match(ui, /including the people who make Fairground, can move it/);
  assert.doesNotMatch(ui, /Fairground turns it into this payment/);
});

test('more than 10% or $1 extra pauses and asks; nothing is converted or paid until the payer agrees', async () => {
  assert.equal(extraNeedsAsking(900_000n, 50_000_000n), false);
  assert.equal(extraNeedsAsking(1_100_000n, 50_000_000n), true, 'over $1');
  assert.equal(extraNeedsAsking(300_000n, 2_000_000n), true, 'over 10%');
  assert.equal(extraNeedsAsking(150_000n, 2_000_000n), false);

  const { chain, net, payer, recipient } = setup();
  const [dev, relay] = [recipient(), recipient()];
  const requests = [{ to: dev, amount: 2_000_000n, memo: 'fairground:development' }, { to: relay, amount: 2_000_000n, memo: 'fairground:relay:wss://r.test' }];
  const need = await algoToBuy(4_000_000n, net);
  chain.fund(payer.address, need + 20_000_000n); // $2 more than needed: an exchange minimum, say.
  const held = chain.accounts.get(payer.address)!.algo;
  const ask = await passThrough(payer, requests, { ...net, ownsHolding: false });
  assert.equal(ask.status, 'extra');
  assert.ok(ask.status === 'extra' && ask.to === dev && ask.extra > 1_900_000n && ask.extra < 2_100_000n, JSON.stringify(ask, (_, v) => (typeof v === 'bigint' ? String(v) : v)));
  assert.equal(chain.accounts.get(dev)!.usdc, 0n, 'nothing paid');
  assert.ok(chain.accounts.get(payer.address)!.algo <= held, 'and the wallet is not closed');
  // Agreeing pays it, with the extra to the first recipient as before.
  const done = await passThrough(payer, requests, { ...net, ownsHolding: true, acceptExtra: true });
  assert.equal(done.status, 'paid');
  assert.ok(chain.accounts.get(dev)!.usdc! > 3_500_000n);
});

test('a usual extra (within 10% and $1) is paid without asking', async () => {
  const { chain, net, payer, recipient } = setup();
  const to = recipient();
  chain.fund(payer.address, await algoToBuy(5_000_000n, net) + 3_000_000n); // $0.30 more.
  assert.equal((await passThrough(payer, [{ to, amount: 5_000_000n, memo: 'fairground:support:x' }], { ...net, ownsHolding: false })).status, 'paid');
});

test('a payment over the per-payment ceiling is refused, and the ceiling is $250 and shown', async () => {
  assert.equal(NO_BALANCE_CEILING, 250_000_000n);
  const { net, payer, recipient } = setup();
  await assert.rejects(passThrough(payer, [{ to: recipient(), amount: 250_000_001n, memo: 'm' }], { ...net, ownsHolding: false }), /limited to \$250/);
  const ui = read('app/src/components/PassThroughPay.tsx');
  assert.match(ui, /Limit: \{usd\(NO_BALANCE_CEILING\)\} per payment/);
  assert.match(read('app/src/lib/walletActions.ts'), /total > NO_BALANCE_CEILING/);
});

test('card checkout is off by default, in code and in the example config', async () => {
  assert.equal(paymentsEnabled({}), false);
  for (const value of ['', 'false', 'TRUE', '1', 'yes', undefined]) assert.equal(paymentsEnabled({ PAYMENTS_ENABLED: value }), false, `value ${value}`);
  assert.equal(paymentsEnabled({ PAYMENTS_ENABLED: 'true' }), true);
  assert.match(read('gateway/payments/.env.example'), /^PAYMENTS_ENABLED=false$/m);
  assert.doesNotMatch(read('gateway/payments/.env.example'), /^PAYMENTS_ENABLED=true/m);
  assert.match(read('gateway/payments.ts'), /paymentsEnabled\(process\.env\)/);
  const gateway = createGateway({ relays: [], base: '/fg', appUrl: 'https://app.test/' });
  assert.deepEqual(await (await gateway(new Request('https://gw.test/fg/wallet/config'))).json(), { ramp: false });
  // The app only offers the card when the gateway says so.
  assert.match(read('app/src/components/PassThroughPay.tsx'), /const card = !!wallet\.config\?\.ramp;/);
});
