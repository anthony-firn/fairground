import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { generateSecretKey } from 'nostr-tools/pure';
import { createGateway } from '../src/gateway.ts';
import { algoToBuy, estimateExtra, extraNeedsAsking, extraOverCeiling, NO_BALANCE_CEILING, PASS_THROUGH_RESERVE, passThrough } from '../src/passthrough.ts';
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
  const before = chain.accounts.get(payer.address)!.algo;
  const ask = await passThrough(payer, requests, { ...net, ownsHolding: false });
  assert.equal(ask.status, 'extra');
  if (ask.status !== 'extra') return;
  assert.equal(ask.to, dev);
  assert.ok(ask.extra > 1_900_000n && ask.extra < 2_100_000n, `extra ${ask.extra}`);
  assert.equal(chain.accounts.get(dev)!.usdc, 0n, 'nothing paid');
  assert.equal(chain.accounts.get(relay)!.usdc, 0n, 'nothing paid');
  const after = chain.accounts.get(payer.address)!;
  assert.ok(after.algo >= before - 2_000n && !after.usdc, 'not converted, not closed: only the set-up fee was spent');
  // Agreeing to that amount pays it, with the extra to the first recipient as before.
  const done = await passThrough(payer, requests, { ...net, ownsHolding: true, acceptedExtra: ask.extra });
  assert.equal(done.status, 'paid');
  assert.ok(chain.accounts.get(dev)!.usdc! > 3_500_000n);
});

test('spare ALGO sent after a short conversion is counted with the USDC already held', async () => {
  for (const [owed, usdc, algoSent] of [[5_000_000n, 4_500_000n, 40_000_000n], [100_000_000n, 97_000_000n, 500_000_000n]] as const) {
    const { chain, net, payer, recipient } = setup();
    const to = recipient();
    chain.fund(payer.address, PASS_THROUGH_RESERVE + algoSent, usdc);
    const r = await passThrough(payer, [{ to, amount: owed, memo: 'fairground:support:x' }], { ...net, ownsHolding: true });
    assert.equal(r.status, 'extra', `owed ${owed}`);
    assert.equal(chain.accounts.get(to)!.usdc, 0n, 'nothing paid');
  }
});

test('retrying after the conversion does not ask about the expected buffer', async () => {
  const { chain, net, payer, recipient } = setup();
  const to = recipient();
  chain.fund(payer.address, PASS_THROUGH_RESERVE, 103_000_000n); // $100 plus the usual 3%.
  const r = await passThrough(payer, [{ to, amount: 100_000_000n, memo: 'fairground:support:x' }], { ...net, ownsHolding: true });
  assert.equal(r.status, 'paid');
});

test('an agreed extra is an amount: more arriving afterwards asks again', async () => {
  const { chain, net, payer, recipient } = setup();
  const to = recipient();
  const request = { to, amount: 5_000_000n, memo: 'm' };
  chain.fund(payer.address, (await algoToBuy(5_000_000n, net)) + 20_000_000n);
  const ask = await passThrough(payer, [request], { ...net, ownsHolding: false });
  assert.equal(ask.status, 'extra');
  const agreed = ask.status === 'extra' ? ask.extra : 0n;
  chain.fund(payer.address, 100_000_000n); // $10 more arrives before the retry.
  const again = await passThrough(payer, [request], { ...net, ownsHolding: true, acceptedExtra: agreed });
  assert.equal(again.status, 'extra');
  assert.equal(chain.accounts.get(to)!.usdc, 0n);
});

test('money that arrives while converting is counted again before anything is paid on', async () => {
  const { chain, net, payer, recipient } = setup();
  const to = recipient();
  chain.fund(payer.address, await algoToBuy(5_000_000n, net));
  // $10 of USDC lands in the wallet after the extra was checked, while the router converts.
  const routerFetch: typeof fetch = async (input, init) => {
    if (String(input).includes('/prepare/swap')) chain.fund(payer.address, 0n, 10_000_000n);
    return net.routerFetch(input, init);
  };
  const r = await passThrough(payer, [{ to, amount: 5_000_000n, memo: 'm' }], { ...net, routerFetch, ownsHolding: false });
  assert.equal(r.status, 'extra', 'the payer is asked instead of the $10 closing out to the recipient');
  assert.equal(chain.accounts.get(to)!.usdc, 0n);
});

test('an accepted extra cannot take a payment over the $250 ceiling', async () => {
  const { chain, net, payer, recipient } = setup();
  const to = recipient();
  chain.fund(payer.address, (await algoToBuy(200_000_000n, net)) + 5_000_000_000n); // $500 extra.
  const request = { to, amount: 200_000_000n, memo: 'm' };
  const ask = await passThrough(payer, [request], { ...net, ownsHolding: false });
  assert.equal(ask.status, 'extra');
  const agreed = ask.status === 'extra' ? ask.extra : 0n;
  await assert.rejects(passThrough(payer, [request], { ...net, ownsHolding: true, acceptedExtra: agreed }), /over the \$250 limit/);
  assert.equal(chain.accounts.get(to)!.usdc, 0n);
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

test('an extra that would pass the ceiling hides "Pay, and give" and says why', () => {
  assert.equal(extraOverCeiling(5_000_000n, 248_000_000n), true);
  assert.equal(extraOverCeiling(1_000_000n, 248_000_000n), false); // within the usual extra: no asking, under the ceiling
  assert.equal(extraOverCeiling(20_000_000n, 100_000_000n), false); // asks, but stays under the ceiling
  const ui = read('app/src/components/PassThroughPay.tsx');
  assert.match(ui, /extraOverCeiling\(result\.extra, total\)\s*\? <p[^>]*data-testid="extra-over-limit"[^]*?: <button[^]*?>Pay, and give/);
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
