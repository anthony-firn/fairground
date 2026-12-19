import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyLookup } from '../src/pq.ts';
import {
  createIndexAttestation,
  DEFAULT_INDEX,
  formatUsd,
  indexChangeProblem,
  indexedAmount,
  parseIndexValue,
  parseUsd,
  resolvedPeriods,
  resolvedValues,
  resolveIndexValue,
  type IndexedPrice,
} from '../src/pricing.ts';
import { actor, fromRelay } from './helpers.ts';

// Index values here are illustrative, not real CPI readings.
const price = (usd: string): IndexedPrice => ({ amount: parseUsd(usd), currency: 'USD', index: DEFAULT_INDEX, basePeriod: '2026-08' });

test('dollar amounts parse to micro-dollars and format back', () => {
  assert.equal(parseUsd('500'), 500_000_000n);
  assert.equal(parseUsd('0.000001'), 1n);
  assert.equal(formatUsd(502_500_000n), '502.50');
  assert.equal(formatUsd(1n), '0.000001');
  assert.throws(() => parseUsd('5e2'));
  assert.throws(() => parseUsd('1.0000001'));
});

test('index values parse to thousandths and must be positive', () => {
  assert.equal(parseIndexValue('324.368'), 324_368n);
  assert.equal(parseIndexValue('300'), 300_000n);
  assert.throws(() => parseIndexValue('0'));
  assert.throws(() => parseIndexValue('-1'));
});

test('a price rises with the index, rounds up for the creator, and never drops below nominal', () => {
  assert.equal(indexedAmount(price('500'), 330_000n, 333_300n), parseUsd('505'));
  assert.equal(indexedAmount({ ...price('500'), amount: 1n }, 3n, 4n), 2n);
  assert.equal(indexedAmount(price('500'), 330_000n, 320_000n), parseUsd('500'));
});

const [p1, p2, stranger] = [actor(), actor(), actor()];
const lookup = keyLookup([p1.binding, p2.binding, stranger.binding]);
const policy = { index: DEFAULT_INDEX, publishers: [p1.pubkey, p2.pubkey], threshold: 2 };
const attest = (who: typeof p1, period: string, value: string, created_at = 1_790_000_000) =>
  fromRelay(createIndexAttestation(who.nostrKey, who.pq, { index: DEFAULT_INDEX, period, value, source: 'https://www.bls.gov/cpi/' }, created_at));

test('an index value counts when enough trusted publishers agree', () => {
  const agreed = [attest(p1, '2026-08', '330.0'), attest(p2, '2026-08', '330.000')];
  assert.equal(resolveIndexValue(agreed, policy, '2026-08', lookup), 330_000n);
  assert.equal(resolveIndexValue(agreed.slice(0, 1), policy, '2026-08', lookup), undefined, 'one is below threshold');
});

test('disagreement, untrusted publishers and late attestations do not count', () => {
  const split = [attest(p1, '2026-08', '330.000'), attest(p2, '2026-08', '331.000')];
  assert.equal(resolveIndexValue(split, policy, '2026-08', lookup), undefined);

  const outsider = [attest(p1, '2026-08', '330.000'), attest(stranger, '2026-08', '330.000')];
  assert.equal(resolveIndexValue(outsider, policy, '2026-08', lookup), undefined);

  const late = [attest(p1, '2026-08', '330.000', 1_790_000_100), attest(p2, '2026-08', '330.000', 1_790_000_200)];
  assert.equal(resolveIndexValue(late, policy, '2026-08', lookup, 1_790_000_150), undefined);
  assert.equal(resolveIndexValue(late, policy, '2026-08', lookup, 1_790_000_200), 330_000n);

  const flipFlop = [...late, attest(p1, '2026-08', '329.000', 300)];
  assert.equal(resolveIndexValue(flipFlop, policy, '2026-08', lookup), undefined);
});

test('resolved periods are listed newest first', () => {
  const all = ['2026-08', '2026-09', '2026-10'].flatMap((period) => [attest(p1, period, '330'), attest(p2, period, '330')]);
  all.push(attest(p1, '2026-11', '331'));
  assert.deepEqual(resolvedPeriods(all, policy, lookup), ['2026-10', '2026-09', '2026-08']);
});

test('a value that jumps more than 3% a month from the last accepted one is refused, and so is a month still to come', () => {
  const T = 1_793_000_000; // 2026-10-26
  const both = (period: string, value: string, at = T) => [attest(p1, period, value, at), attest(p2, period, value, at)];
  const honest = [...both('2026-07', '329.000'), ...both('2026-08', '330.000'), ...both('2026-09', '331.000')];
  assert.deepEqual(resolvedPeriods(honest, policy, lookup, T), ['2026-09', '2026-08', '2026-07']);
  // A stolen publisher key signs 100 times the value for a new month, then keeps going from there.
  const stolen = [...honest, ...both('2026-10', '33100.000'), ...both('2026-11', '33200.000')];
  assert.equal(resolveIndexValue(stolen, policy, '2026-10', lookup), undefined, 'a 100x month is refused');
  assert.equal(resolveIndexValue(stolen, policy, '2026-11', lookup), undefined, 'and so is everything built on it');
  assert.equal(resolvedPeriods(stolen, policy, lookup)[0], '2026-09', 'prices stay on the last plausible month');
  assert.equal(resolveIndexValue([...honest, ...both('2026-10', '200.000')], policy, '2026-10', lookup), undefined, 'nor may it jump backwards');
  assert.equal(resolveIndexValue([...honest, ...both('2026-11', '335.000')], policy, '2026-11', lookup), 335_000n, 'a gap of two months allows two months of change');
  assert.equal(resolveIndexValue([...honest, ...both('2027-06', '340.000')], policy, '2027-06', lookup, T), undefined, 'a month that hasn’t come yet doesn’t count');
  assert.match(indexChangeProblem('2026-09', 331_000n, '2026-10', 380_000n) ?? '', /3%/);
  assert.equal(indexChangeProblem('2026-09', 331_000n, '2026-10', 340_000n), undefined);
});

test('a stolen key can not widen the monthly bound by contradicting its own months, nor pick any first value', () => {
  const T = 1_793_000_000; // 2026-10-26
  const one = { index: DEFAULT_INDEX, publishers: [p1.pubkey], threshold: 1 };
  // BLS CPI-U, January 2025 to September 2026 (October 2025 was never published).
  const bls = [['2025-01', '317.671'], ['2025-06', '322.561'], ['2025-12', '324.054'], ['2026-06', '333.952'], ['2026-09', '336.940']];
  const honest = bls.map(([period, value]) => attest(p1, period, value));
  assert.deepEqual(resolvedPeriods(honest, one, lookup, T), ['2026-09', '2026-06', '2025-12', '2025-06', '2025-01']);
  // The key signs a second value for every month after the first, so only January 2025 still counts, then a value
  // 21 months on: within 3% a month of January over 21 months, but 21% above it.
  const stolen = [...honest, ...bls.slice(1).map(([period]) => attest(p1, period, '318.000')), attest(p1, '2026-10', '384.000')];
  assert.deepEqual([...resolvedValues(stolen, one, lookup, T).keys()], ['2025-01'], 'a long gap allows three months of change, 9%, no more');
  assert.equal(indexChangeProblem('2025-01', 317_671n, '2026-10', 346_000n), undefined, '9% after a long gap is still accepted');
  assert.match(indexChangeProblem('2025-01', 317_671n, '2026-10', 347_000n) ?? '', /9% at most/);

  // With nothing before it, a first value 100 times CPI-U is refused; one near the published series counts.
  assert.equal(resolvedValues([attest(p1, '2026-09', '33100.000')], one, lookup, T).size, 0);
  assert.equal(resolvedValues([attest(p1, '2025-02', '330.000')], one, lookup, T).size, 0, 'more than 1% a month from January 2025');
  assert.deepEqual([...resolvedValues([attest(p1, '2026-09', '336.940')], one, lookup, T)], [['2026-09', 336_940n]]);
  // An index with no anchor has no such bound, as the docs say.
  const custom = { ...one, index: 'uk-cpih' };
  const other = fromRelay(createIndexAttestation(p1.nostrKey, p1.pq, { index: 'uk-cpih', period: '2026-09', value: '33100', source: 'x' }, 1_790_000_000));
  assert.equal(resolvedValues([other], custom, lookup, T).get('2026-09'), 33_100_000n);
  // Without `before`, a month still to come is refused against today.
  const next = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 7);
  assert.equal(resolvedValues([attest(p1, next, '336.940')], one, lookup).size, 0);
});
