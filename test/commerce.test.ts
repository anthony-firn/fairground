import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { randomBytes } from '@noble/hashes/utils.js';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import {
  canBuy,
  checkOrders,
  createCredential,
  createListing,
  createReview,
  createStore,
  credentialsFor,
  formatPrice,
  newOrderId,
  orderIdFor,
  orderPayment,
  orderTotal,
  parseListing,
  parseOrder,
  parseOrderUpdate,
  parseStore,
  priceMicros,
  reliability,
  sellerTerms,
  verifyReviews,
  type Order,
  type Quote,
} from '../src/commerce.ts';
import { encodeGeohash, geohashTags } from '../src/geohash.ts';
import { KIND } from '../src/kinds.ts';
import { MEMO } from '../src/memos.ts';
import { keyLookup } from '../src/pq.ts';
import { parseUsd } from '../src/pricing.ts';
import { encodeAddress, RAIL } from '../src/rails/algorand.ts';
import type { Rail, Transfer } from '../src/rails/rail.ts';
import { actor, fromRelay } from './helpers.ts';

const [seller, buyer, friend, stranger, issuer] = [actor(), actor(), actor(), actor(), actor()];
const pqKeyOf = keyLookup([seller, buyer, friend, stranger, issuer].map((a) => a.binding));
const payTo = { rail: RAIL, address: encodeAddress(randomBytes(32)) };

test('geohashes encode known places and expand into area tags', () => {
  assert.equal(encodeGeohash(57.64911, 10.40744, 11), 'u4pruydqqvj');
  assert.deepEqual(geohashTags('9q8yy'), [['g', '9q'], ['g', '9q8'], ['g', '9q8y'], ['g', '9q8yy']]);
  assert.deepEqual(geohashTags('not a hash!'), []);
});

test('a listing round-trips as NIP-99 and can be bought only with signed USD payment details', () => {
  const ev = fromRelay(createListing(seller.nostrKey, seller.pq, {
    type: 'food', title: 'Bean burrito', description: 'With salsa verde.', price: { amount: '12.50', currency: 'USD' },
    images: ['https://example.com/b.jpg'], categories: ['Mexican'], location: 'Mission, SF', geohash: '9q8yy',
    payTo, fulfillment: ['pickup', 'delivery'], store: `33477:${seller.pubkey}:taqueria`,
  }));
  assert.equal(ev.kind, 30402);
  const l = parseListing(ev, pqKeyOf)!;
  assert.equal(l.type, 'food');
  assert.deepEqual(l.categories, ['food', 'mexican']);
  assert.equal(l.geohash, '9q8yy');
  assert.equal(l.store, `33477:${seller.pubkey}:taqueria`);
  assert.equal(priceMicros(l.price!), parseUsd('12.5'));
  assert.equal(formatPrice(l.price), '$12.50');
  assert.ok(canBuy(l));
  assert.equal(canBuy(parseListing(ev, () => undefined)!), false, 'unverifiable payment details');
  assert.equal(formatPrice({ amount: '20', currency: 'USD', frequency: 'hour' }), '$20.00 / hour');
  assert.equal(formatPrice({ amount: '0', currency: 'USD' }), 'Free');
});

test('listings from other NIP-99 apps are readable but not bought in-app', () => {
  const foreign = finalizeEvent({
    kind: 30402, created_at: 1_790_000_000, content: 'Vintage lamp',
    tags: [['d', 'lamp'], ['title', 'Lamp'], ['price', '21000', 'SATS'], ['t', 'electronics'], ['image', 'https://x.example/l.png']],
  }, stranger.nostrKey);
  const l = parseListing(foreign, pqKeyOf)!;
  assert.equal(l.type, 'item');
  assert.equal(formatPrice(l.price), '21000 SATS');
  assert.equal(canBuy(l), false);
});

test('a storefront round-trips', () => {
  const s = parseStore(fromRelay(createStore(seller.nostrKey, seller.pq, {
    slug: 'taqueria', kind: 'restaurant', name: 'La Taqueria', about: 'Burritos since 1973', hours: 'Daily 11–9',
    fulfillment: ['pickup'], payTo, open: true,
  })), pqKeyOf)!;
  assert.equal(s.kind, 'restaurant');
  assert.equal(s.address, `33477:${seller.pubkey}:taqueria`);
  assert.equal(s.open, true);
  assert.ok(s.pqVerified);
});

test('order messages are validated, including that the total adds up', () => {
  const { orderId, nonce } = newOrderId(buyer.pubkey);
  assert.equal(orderIdFor(buyer.pubkey, nonce), orderId);
  const lines = [{ listing: 'a', title: 'Burrito', quantity: 2, unitPrice: parseUsd('12.5').toString() }];
  const order: Order = { type: 'fairground/order', orderId, lines, total: orderTotal(lines).toString(), fulfillment: 'pickup', note: '6pm', payTo };
  assert.deepEqual(parseOrder(JSON.parse(JSON.stringify(order))), order);
  assert.equal(parseOrder({ ...order, total: '1' }), undefined, 'a tampered total is rejected');
  assert.equal(parseOrder({ ...order, fulfillment: 'teleport' }), undefined);
  assert.deepEqual(parseOrderUpdate({ type: 'fairground/order-status', orderId, status: 'ready' }), { type: 'fairground/order-status', orderId, status: 'ready', note: undefined });
  assert.equal(parseOrderUpdate({ type: 'fairground/order-status', orderId, status: 'teleported' }), undefined);
});

/** A rail whose chain holds exactly these transfers. */
const chain = (transfers: Transfer[]): Rail => ({
  id: RAIL, label: 't', isAddress: () => true, canReceive: async () => true, paymentLink: () => '',
  fetchTransfer: async (id) => {
    const t = transfers.find((x) => x.id === id);
    if (!t) throw new Error('not found');
    return t;
  },
  listTransfers: async ({ address, notePrefix }) => transfers.filter((t) => t.receiver === address && t.note.startsWith(notePrefix)),
});

test('an order is paid when transfers with its memo reach the total', async () => {
  const { orderId } = newOrderId(buyer.pubkey);
  const lines = [{ listing: 'a', title: 'Burrito', quantity: 1, unitPrice: parseUsd('12.5').toString() }];
  const order: Order = { type: 'fairground/order', orderId, lines, total: orderTotal(lines).toString(), fulfillment: 'pickup', note: '', payTo };
  const t = (amount: string): Transfer => ({ id: 'T1', sender: 'S', receiver: payTo.address, amount: parseUsd(amount), note: MEMO.order(orderId), time: 1 });
  assert.equal((await orderPayment(order, chain([t('5')]), 0, BigInt(order.total))).complete, false);
  assert.equal((await orderPayment(order, chain([t('12.5')]), 0, BigInt(order.total))).complete, true);
  assert.equal((await orderPayment(order, chain([t('5'), t('5'), t('5')]), 0, BigInt(order.total))).paid, parseUsd('5'), 'one transfer listed twice counts once');
});

const bike = parseListing(fromRelay(createListing(seller.nostrKey, seller.pq, {
  type: 'item', title: 'Bike', description: 'Road bike', price: { amount: '500', currency: 'USD' }, images: [], categories: [], payTo, fulfillment: ['pickup'],
})))!;
test('an a tag whose value is not a string is skipped when finding the store, not thrown on', () => {
  const store = `${KIND.store}:${seller.pubkey}:shop`;
  const tags = (...extra: unknown[][]) => ({ ...bike.event, tags: [...extra, ...bike.event.tags] }) as Event;
  assert.equal(parseListing(tags(['a', 7]))!.store, undefined);
  assert.equal(parseListing(tags(['a', 7], ['a', store]))!.store, store);
});

/** An order for the bike, as the buyer's app sends it: with the nonce behind its number. */
const orderFor = (over: Partial<Order> = {}, unitPrice = priceMicros(bike.price!).toString()): Order => {
  const lines = [{ listing: bike.address, title: 'Bike', quantity: 1, unitPrice }];
  return { type: 'fairground/order', ...newOrderId(buyer.pubkey), lines, total: orderTotal(lines).toString(), fulfillment: 'pickup', note: '', payTo, ...over };
};
const fromBuyer = (order: Order) => ({ order, from: buyer.pubkey });

test('a seller counts an order as paid only at their own address and prices, and each order number once', async () => {
  const terms = sellerTerms([bike], [], [], payTo.address);
  const buyersOther = { rail: RAIL, address: encodeAddress(randomBytes(32)) };
  const pay = (o: Order, to: string, amount: bigint): Transfer => ({ id: `T-${o.orderId}`, sender: 'B', receiver: to, amount, note: MEMO.order(o.orderId), time: 1 });

  // The buyer names a second wallet of their own and pays it.
  const selfPaid = orderFor({ payTo: buyersOther });
  const [a] = checkOrders([fromBuyer(selfPaid)], terms);
  assert.equal(a.due, undefined, 'no payment counts for an order that pays someone else');
  assert.match(a.problems[0], /isn’t yours/);

  // The buyer prices a $500 bike at one micro-dollar and pays that.
  const cheap = orderFor({}, '1');
  const [b] = checkOrders([fromBuyer(cheap)], terms);
  assert.equal(b.due, parseUsd('500'), 'what is owed comes from the listing, not the order');
  assert.match(b.problems[0], /priced at \$0\.000001; yours is \$500/);
  assert.equal((await orderPayment(cheap, chain([pay(cheap, payTo.address, 1n)]), 0, b.due!)).complete, false);

  // The buyer sends a second order with the number of one they already paid.
  const first = orderFor();
  const again = { ...orderFor(), orderId: first.orderId, nonce: first.nonce };
  const checks = checkOrders([first, again].map(fromBuyer), terms);
  assert.deepEqual(checks.map((c) => c.due), [undefined, undefined], 'one payment can’t pay two orders');
  assert.match(checks[1].problems[0], /used by another order/);

  const honest = orderFor();
  const [ok] = checkOrders([fromBuyer(honest)], terms);
  assert.deepEqual(ok.problems, []);
  assert.equal((await orderPayment(honest, chain([pay(honest, payTo.address, parseUsd('500'))]), 0, ok.due!)).complete, true);
  assert.equal(checkOrders([fromBuyer(orderFor({ lines: [{ listing: '30402:someone:else', title: 'Bike', quantity: 1, unitPrice: '1' }] }))], terms)[0].due, undefined, 'unknown listings can’t be priced');
});

test('a listing the seller can not find leaves the price unchecked, not the order refused', () => {
  const terms = sellerTerms([bike], [], [], payTo.address);
  // Deleted, past the 200 listings loaded, or not returned by the relays this time.
  const lines = [{ listing: `30402:${seller.pubkey}:old-lamp`, title: 'Lamp', quantity: 1, unitPrice: parseUsd('40').toString() }];
  const gone = orderFor({ lines, total: parseUsd('40').toString() });
  const [check] = checkOrders([fromBuyer(gone)], terms);
  assert.deepEqual([check.due, check.refused, check.unchecked, check.problems], [undefined, false, ['Lamp'], []]);
  const [elsewhere] = checkOrders([fromBuyer({ ...gone, payTo: { rail: RAIL, address: encodeAddress(randomBytes(32)) } })], terms);
  assert.equal(elsewhere.refused, true, 'an order that pays someone else is still refused');
  const ui = readFileSync(new URL('../app/src/screens/Orders.tsx', import.meta.url), 'utf8');
  assert.match(ui, /check\.refused \? 'No payment can count for this order/);
  assert.match(ui, /due === undefined \? `Couldn't check the price of/);
});

test('someone who copies a paid order number from the public memo can not take the order away from its buyer', () => {
  const terms = sellerTerms([bike], [], [], payTo.address);
  const honest = orderFor();
  assert.equal(parseOrder(JSON.parse(JSON.stringify(honest)))?.nonce, honest.nonce, 'the nonce travels with the order');
  assert.equal(parseOrder({ ...honest, nonce: 'not a nonce' }), undefined);
  // The number is on chain once paid. A stranger sends the seller an order with it, without the nonce or with it.
  const copied = { order: { ...honest, nonce: undefined, note: 'copied from the memo' }, from: stranger.pubkey };
  const withNonce = { order: { ...honest, note: 'nonce leaked somehow' }, from: stranger.pubkey };
  const checks = checkOrders([fromBuyer(honest), copied, withNonce], terms);
  assert.deepEqual(checks.map((c) => c.due), [parseUsd('500'), undefined, undefined], 'the buyer who proves the number keeps the order');
  assert.deepEqual(checks[0].problems, []);
  assert.match(checks[1].problems.join(' '), /used by another order/);
  assert.match(checks[2].problems.join(' '), /wasn't made by the person who sent it/);
  // Orders from older apps carry no nonce and keep the strict rule: a reused number counts for neither order.
  const legacy = { ...honest, nonce: undefined };
  assert.equal(checkOrders([fromBuyer(legacy)], terms)[0].due, parseUsd('500'));
  assert.deepEqual(checkOrders([fromBuyer(legacy), { ...copied, order: legacy }], terms).map((c) => c.due), [undefined, undefined]);
  // The app sends the nonce with every order it places.
  const market = readFileSync(new URL('../app/src/screens/Market.tsx', import.meta.url), 'utf8');
  assert.equal(market.match(/type: 'fairground\/order', orderId, nonce,/g)?.length, 2);
});

test('a quote prices only orders from the person it was sent to', () => {
  const quote: Quote = { type: 'fairground/quote', listing: bike.address, title: 'Bike', amount: parseUsd('50').toString(), payTo };
  const terms = sellerTerms([bike], [], [{ quote, to: buyer.pubkey }], payTo.address);
  const atQuote = (who: typeof buyer, listing = bike.address) => {
    const lines = [{ listing, title: 'Bike', quantity: 1, unitPrice: quote.amount }];
    const order: Order = { type: 'fairground/order', ...newOrderId(who.pubkey), lines, total: quote.amount, fulfillment: 'pickup', note: '', payTo };
    return { order, from: who.pubkey };
  };
  assert.equal(checkOrders([atQuote(buyer)], terms)[0].due, parseUsd('50'), 'the person quoted pays the quote');
  const [other] = checkOrders([atQuote(stranger)], terms);
  assert.equal(other.due, parseUsd('500'), 'anyone else owes the listed price');
  assert.match(other.problems.join(' '), /priced at \$50\.00; yours is \$500\.00/);
  // A quote for someone's request (not one of the seller's listings) prices nothing for anyone else.
  const ride = sellerTerms([], [], [{ quote: { ...quote, listing: '30402:requester:ride' }, to: buyer.pubkey }], payTo.address);
  assert.equal(checkOrders([atQuote(buyer, '30402:requester:ride')], ride)[0].due, parseUsd('50'));
  assert.equal(checkOrders([atQuote(stranger, '30402:requester:ride')], ride)[0].due, undefined);
  assert.match(readFileSync(new URL('../app/src/screens/Orders.tsx', import.meta.url), 'utf8'), /\(\{ quote: parseQuote\(m\.data\), to: m\.to \}\)/);
});

test('only the paying buyer can attach a review to a payment, once', async () => {
  const { orderId, nonce } = newOrderId(buyer.pubkey);
  const transfer: Transfer = { id: 'TX'.padEnd(52, 'A'), sender: 'S', receiver: payTo.address, amount: parseUsd('25'), note: MEMO.order(orderId), time: 100 };
  const review = (who: typeof buyer, n = nonce, rating: 1 | 5 = 5) => fromRelay(createReview(who.nostrKey, who.pq, {
    seller: seller.pubkey, rating, text: 'Great', rail: RAIL, txid: transfer.id, orderId, nonce: n,
  }));
  const honest = review(buyer);
  const thief = review(stranger);
  const duplicate = review(buyer, nonce, 1);
  const verified = await verifyReviews([honest, thief, duplicate], new Set([payTo.address]), chain([transfer]), pqKeyOf);
  assert.deepEqual(verified.map((v) => [v.reviewer, v.rating, v.amount]), [[buyer.pubkey, 5, parseUsd('25')]]);
  const elsewhere = await verifyReviews([honest], new Set([encodeAddress(randomBytes(32))]), chain([transfer]), pqKeyOf);
  assert.equal(elsewhere.length, 0, 'the payment went to someone else');
});

test('reliability weights trusted reviewers above strangers', () => {
  const r = (reviewer: string, rating: number) => ({ event: {} as never, reviewer, rating, text: '', amount: 1n, paidAt: 0 });
  const reviews = [r(friend.pubkey, 2), r(friend.pubkey, 2), ...Array.from({ length: 4 }, () => r(stranger.pubkey, 5))];
  const trust = (pk: string) => (pk === friend.pubkey ? 1 : 0);
  const result = reliability(reviews, trust);
  assert.equal(result.verifiedOrders, 6);
  assert.equal(result.fromTrusted, 2);
  assert.equal(result.repeatCustomers, 2);
  assert.ok(result.rating! < 4, `strangers' 5 stars don't drown out a trusted 2 (got ${result.rating})`);
});

test('credentials show the strongest trusted claim, and drop expired or unknown ones', () => {
  const now = 1_790_000_000;
  const events = [
    createCredential(seller.nostrKey, seller.pq, { subject: seller.pubkey, type: 'drivers-license', note: 'Class C' }),
    createCredential(friend.nostrKey, friend.pq, { subject: seller.pubkey, type: 'drivers-license' }),
    createCredential(issuer.nostrKey, issuer.pq, { subject: seller.pubkey, type: 'background-check', expires: now + 1000 }),
    createCredential(issuer.nostrKey, issuer.pq, { subject: seller.pubkey, type: 'food-handler', expires: now - 1 }),
    createCredential(stranger.nostrKey, stranger.pq, { subject: seller.pubkey, type: 'commercial-insurance' }),
  ].map(fromRelay);
  const views = credentialsFor(seller.pubkey, events, { trustedIssuers: new Set([issuer.pubkey]), follows: new Set([friend.pubkey]), pqKeyOf, at: now });
  assert.deepEqual(views.map((v) => [v.type, v.status]), [['background-check', 'verified'], ['drivers-license', 'vouched']]);
  assert.equal(events[0].kind, KIND.credential);
});

test('quotes for requests are validated', async () => {
  const { parseQuote } = await import('../src/commerce.ts');
  const quote = { type: 'fairground/quote', listing: '30402:x:ride', title: 'Airport ride', amount: parseUsd('30').toString(), payTo };
  assert.deepEqual(parseQuote(quote), { ...quote, note: undefined });
  assert.equal(parseQuote({ ...quote, amount: '0' }), undefined);
  assert.equal(parseQuote({ ...quote, payTo: undefined }), undefined);
});

test('a malformed payment address makes a listing, store or quote unpayable instead of breaking the payment sheet', async () => {
  const { parseQuote } = await import('../src/commerce.ts');
  const bad = { rail: RAIL, address: 'NOT-AN-ALGORAND-ADDRESS' };
  const listing = parseListing(fromRelay(createListing(seller.nostrKey, seller.pq, {
    type: 'item', title: 'Lamp', description: 'Brass', price: { amount: '40', currency: 'USD' }, images: [], categories: [], payTo: bad, fulfillment: ['pickup'],
  })), pqKeyOf)!;
  assert.equal(listing.payTo, undefined);
  assert.equal(canBuy(listing), false);
  assert.equal(parseStore(fromRelay(createStore(seller.nostrKey, seller.pq, { slug: 'store', kind: 'shop', name: 'Lamps', about: '', fulfillment: ['pickup'], payTo: bad, open: true })), pqKeyOf), undefined);
  assert.equal(parseQuote({ type: 'fairground/quote', listing: 'a', title: 'Ride', amount: '5000000', payTo: bad }), undefined);
  assert.ok(parseQuote({ type: 'fairground/quote', listing: 'a', title: 'Ride', amount: '5000000', payTo }));
});

test('a message is known by the hash of its content, not the id its sender claims', async () => {
  const nip59 = await import('nostr-tools/nip59');
  const { getEventHash } = await import('nostr-tools/pure');
  const { readFileSync } = await import('node:fs');
  const [me, them] = [generateSecretKey(), generateSecretKey()];
  const to = [['p', getPublicKey(me)]];
  const earlier = nip59.createRumor({ kind: 14, content: 'Order: 1 lamp, $40', tags: to, created_at: 100 }, them);
  // A correspondent reuses the id of an earlier message to replace it in the thread.
  const forged = { ...nip59.createRumor({ kind: 14, content: 'Order: 1 lamp, $4', tags: to, created_at: 100 }, them), id: earlier.id };
  const got = nip59.unwrapEvent(nip59.createWrap(nip59.createSeal(forged, them, getPublicKey(me)), getPublicKey(me)), me);
  assert.equal(got.id, earlier.id, 'unwrapping passes the claimed id through');
  assert.notEqual(getEventHash(got), earlier.id);
  const inbox = readFileSync(new URL('../app/src/lib/dm.ts', import.meta.url), 'utf8');
  assert.match(inbox, /remember\(\{ \.\.\.rumor, id: getEventHash\(rumor\) \}/, 'the inbox keys received messages by their hash');
});
