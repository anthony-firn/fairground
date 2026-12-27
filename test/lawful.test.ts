import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { base64 } from '@scure/base';
import { npubEncode } from 'nostr-tools/nip19';
import { finalizeEvent, type Event } from 'nostr-tools/pure';
import { fileAuditLog } from '../gateway/audit-file.ts';
import { createGateway } from '../src/gateway.ts';
import { authHeader } from '../src/httpauth.ts';
import { KIND } from '../src/kinds.ts';
import {
  auditBreak, checkList, createAuditLog, createListSource, entryId, signList,
  type AuditRecord, type List, type ListEntry, type ListSourceOptions, type TrustedIssuer,
} from '../src/lawful.ts';
import { signHybrid } from '../src/pq.ts';
import { createPodcastEpisode, createShow, parseShow, podcastGuid } from '../src/podcast.ts';
import { startDevRelay } from '../tools/dev-relay.ts';
import { run as listTool } from '../tools/sign-list.ts';
import { fakeMeld, MELD_TEST_OPTIONS } from './fakemeld.ts';
import { actor, DAY, fromRelay } from './helpers.ts';

const T0 = 1_790_000_000;
const ID = 'fairground-gateway';
const issuer = actor();
const stranger = actor();
const creator = actor();
const trusted: TrustedIssuer = { pubkey: issuer.pubkey, pqKey: base64.encode(issuer.pq.publicKey) };
const entry = (kind: ListEntry['kind'], value: string, over: Partial<ListEntry> = {}): ListEntry =>
  ({ kind, value, action: 'block', reason: 'ncii', basis: 'notice 2026-0001', addedAt: T0, ...over });

function draft(version: number, entries: ListEntry[] = [], over: Partial<List> = {}): Omit<List, 'issuer'> {
  return { id: ID, version, issuedAt: T0 + version, expiresAt: T0 + 30 * DAY, scope: ['*'], entries, rules: [], ...over };
}
const signed = (version: number, entries: ListEntry[] = [], over: Partial<List> = {}, by = issuer) =>
  fromRelay(signList(draft(version, entries, over), by.nostrKey, by.pq));
const check = (doc: unknown, now = T0 + DAY, issuers = [trusted]) => checkList(doc, { id: ID, issuers, now });
const problemOf = (doc: unknown, now?: number, issuers?: TrustedIssuer[]) => {
  const c = check(doc, now, issuers);
  return 'problem' in c ? c.problem : 'ok';
};

test('a list checks out only from a trusted issuer, with both signatures, for its id, and before it expires', () => {
  const good = signed(1, [entry('account', creator.pubkey)]);
  const ok = check(good);
  assert.ok('list' in ok && ok.list.entries[0].value === creator.pubkey);
  assert.equal(problemOf(JSON.stringify(good)), 'ok', 'a static file holds the event as JSON');

  const tampered = { ...good, content: good.content.replace(creator.pubkey, stranger.pubkey) };
  assert.equal(problemOf(tampered), 'signature', 'an edited list is refused');
  // A valid Schnorr signature over edited content, keeping the old ML-DSA signature: still refused.
  const resigned = fromRelay(finalizeEvent({ kind: good.kind, created_at: good.created_at, tags: good.tags, content: tampered.content }, issuer.nostrKey));
  assert.equal(problemOf(resigned), 'signature', 'the ML-DSA-65 signature is required as well as Schnorr');
  assert.equal(problemOf(good, undefined, [{ ...trusted, pqKey: base64.encode(stranger.pq.publicKey) }]), 'signature', 'the pinned ML-DSA key must match');

  assert.equal(problemOf(signed(1, [], {}, stranger)), 'issuer', 'a list from an issuer not trusted is refused');
  const otherIssuer = fromRelay(signHybrid({ kind: KIND.lawfulList, created_at: T0 + 1, tags: [['d', ID]], content: JSON.stringify({ ...draft(1), issuer: stranger.pubkey }) }, issuer.nostrKey, issuer.pq));
  assert.equal(problemOf(otherIssuer), 'issuer', 'the list must name the key that signed it');

  assert.equal(problemOf(good, T0 + 30 * DAY), 'expired', 'an expired list is refused');
  assert.equal(problemOf(signed(1, [], { id: 'payments' })), 'id', 'a list for another purpose is refused');
  assert.equal(problemOf('{not json'), 'malformed');
  assert.equal(problemOf({ ...good, kind: 1 }), 'malformed', 'only list events');
  const unknownKind = fromRelay(signHybrid({ kind: KIND.lawfulList, created_at: T0 + 1, tags: [['d', ID]], content: JSON.stringify({ ...draft(1, [{ ...entry('account', creator.pubkey), kind: 'url' as never }]), issuer: issuer.pubkey }) }, issuer.nostrKey, issuer.pq));
  assert.equal(problemOf(unknownKind), 'malformed', 'unknown entry kinds are refused, not skipped');

  assert.throws(() => signList(draft(1, [entry('account', 'not-hex')]), issuer.nostrKey, issuer.pq), /malformed value/);
  assert.throws(() => signList(draft(1, [entry('address', 'ABC')]), issuer.nostrKey, issuer.pq), /chain/);
  assert.throws(() => signList(draft(0), issuer.nostrKey, issuer.pq), /version/);
  assert.doesNotThrow(() => signList(draft(1, [entry('address', 'ABC', { chain: 'algorand', action: 'refusePayment', reason: 'sanctions' }), entry('region', 'UA-43', { action: 'geoGate', reason: 'sanctions' })]), issuer.nostrKey, issuer.pq));
});

type Served = Event | string | Error | undefined;

/** A list host that serves whatever `served` holds, or fails. */
function host() {
  const h = {
    served: undefined as Served,
    fetches: 0,
    fetch: (async () => {
      h.fetches++;
      if (h.served instanceof Error) throw h.served;
      if (h.served === undefined) return new Response('gone', { status: 500 });
      return new Response(typeof h.served === 'string' ? h.served : JSON.stringify(h.served), { headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch,
  };
  return h;
}

test('the last good list stays in force when a list is tampered with, from the wrong issuer, expired, older, conflicting or unreachable', async () => {
  const h = host();
  const logs: string[] = [];
  const audit = createAuditLog();
  let clock = T0 + DAY;
  const source = createListSource({ id: ID, issuers: [trusted], url: 'https://lists.test/gateway.json', bundled: signed(2), fetch: h.fetch, now: () => clock, log: (m) => logs.push(m), audit });
  const version = async () => (await source.ready())?.list.version;

  h.served = signed(3, [entry('account', creator.pubkey)]);
  assert.equal(await version(), 2, 'the bundled list is in force at once; a newer one loads in the background');
  await source.refresh();
  assert.equal(await version(), 3, 'versions go up without a redeploy');
  const offered = async (doc: Served, expected: RegExp) => {
    h.served = doc;
    logs.length = 0;
    await source.refresh();
    assert.equal(await version(), 3);
    assert.match(logs.join('\n'), expected);
    assert.match(logs.join('\n'), /keeping version 3/);
  };
  const v4 = signed(4);
  await offered({ ...v4, content: v4.content.replace('"version":4', '"version":5') }, /signature/);
  await offered(signed(5, [], {}, stranger), /issuer/);
  await offered(signed(6, [], { expiresAt: T0 + DAY }), /expired/);
  await offered(signed(1), /rollback: version 1 is older than 3/);
  await offered(signed(3, [entry('account', stranger.pubkey)]), /conflict/);
  await offered(new Error('connection refused'), /fetch: connection refused/);
  await offered(undefined, /fetch: HTTP 500/);
  await offered('x'.repeat(10_000_001), /too large/);

  // The same refusal is logged once an hour, not on every check.
  h.served = new Error('connection refused');
  logs.length = 0;
  await source.refresh();
  assert.equal(logs.length, 0);

  // A list that expires with no newer one to replace it stays in force, and that is logged.
  clock = T0 + 31 * DAY;
  logs.length = 0;
  assert.equal(await version(), 3);
  assert.match(logs.join('\n'), /expired and no newer list could be loaded; it stays in force/);

  const types = audit.recent().map((r) => `${r.type}${r.reason ? `:${r.reason}` : ''}`);
  for (const t of ['applied', 'rejected:signature', 'rejected:issuer', 'rejected:expired', 'rejected:rollback', 'rejected:conflict', 'rejected:fetch', 'stale']) assert.ok(types.includes(t), t);
  assert.equal(auditBreak([...audit.recent()]), -1);
});

test('a list with no version in force is waited for once, and a source with nothing good says so', async () => {
  const h = host();
  h.served = signed(1);
  const waited = createListSource({ id: ID, issuers: [trusted], url: 'https://lists.test/gateway.json', fetch: h.fetch, now: () => T0 + DAY, log: () => undefined });
  assert.equal((await waited.ready())?.list.version, 1, 'with no bundled list, the first request waits for the fetch');

  const logs: string[] = [];
  const nothing = createListSource({ id: ID, issuers: [trusted], bundled: signed(1, [], {}, stranger), now: () => T0 + DAY, log: (m) => logs.push(m) });
  assert.equal(await nothing.ready(), undefined);
  assert.match(logs.join('\n'), /refused the list from the bundled file \(issuer/);
  assert.match(logs.join('\n'), /no list is in force/);
  assert.equal(nothing.refusesWithoutList, true, 'refusing is the default');
});

test('the audit log is a hash chain: an edited, removed or reordered record is caught, and a restart keeps the highest version', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fg-audit-'));
  try {
    const file = path.join(dir, 'audit.jsonl');
    const first = createListSource({ id: ID, issuers: [trusted], bundled: signed(3), now: () => T0 + DAY, log: () => undefined, audit: fileAuditLog(file) });
    assert.equal((await first.ready())?.list.version, 3);
    assert.equal(statSync(file).mode & 0o777, 0o600, 'only the owner can read the log');

    const logs: string[] = [];
    const restarted = createListSource({ id: ID, issuers: [trusted], bundled: signed(2), now: () => T0 + DAY, log: (m) => logs.push(m), audit: fileAuditLog(file) });
    assert.equal(await restarted.ready(), undefined, 'after a restart, an older bundled list is still a rollback');
    assert.match(logs.join('\n'), /rollback: version 2 is older than 3/);

    const lines = readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    const records = lines.map((l) => JSON.parse(l) as AuditRecord);
    assert.equal(auditBreak(records), -1);
    assert.equal(auditBreak([{ ...records[0], version: 9 }, records[1]]), 0, 'an edited record');
    assert.equal(auditBreak([records[1]]), 0, 'a removed record');
    assert.equal(auditBreak([records[1], records[0]]), 0, 'reordered records');
    writeFileSync(file, `${JSON.stringify({ ...records[0], version: 9 })}\n${lines[1]}\n`);
    assert.throws(() => fileAuditLog(file), /record 1 does not chain/, 'a gateway will not start on a broken log');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const show = createShow(creator.nostrKey, {
  slug: 'list-show', title: 'List show', description: 'A show for blocklist tests.', image: 'https://files.test/art.jpg', author: 'Host',
  category: 'Technology', explicit: false, language: 'en', ownerEmail: 'host@example.com', guid: podcastGuid('https://gw.test/podcast/x/list-show.xml'), created_at: T0,
});
const episode = (n: number) => createPodcastEpisode(creator.nostrKey, {
  show: parseShow(show)!.address, guid: `ep-${n}`, title: `Episode ${n}`, description: 'Test', episode: n,
  audio: { url: `https://files.test/ep-${n}.mp3`, type: 'audio/mpeg', size: 1000, duration: 60 }, created_at: T0 + n,
});
const [ep1, ep2] = [episode(1), episode(2)];

test('the gateway applies the signed list: accounts and episodes come down without a redeploy, and actions are audited without content', async () => {
  const relay = await startDevRelay(7801);
  try {
    relay.events.push(show, ep1, ep2, creator.binding);
    const h = host();
    const audit = createAuditLog();
    const logs: string[] = [];
    let clock = T0 + DAY;
    const blocklist: ListSourceOptions = { id: ID, issuers: [trusted], url: 'https://lists.test/gateway.json', bundled: signed(1), fetch: h.fetch, audit, log: (m) => logs.push(m) };
    const gw = createGateway({ relays: [relay.url], base: '/fg', appUrl: 'https://app.test/', now: () => clock, cacheSeconds: 0, blocklist });
    const feedUrl = `https://gw.test/fg/podcast/${npubEncode(creator.pubkey)}/list-show.xml`;
    const download = (n: number) => gw(new Request(`https://gw.test/fg/podcast/${npubEncode(creator.pubkey)}/list-show/ep-${n}.mp3`));

    const feed = await gw(new Request(feedUrl));
    assert.equal(feed.status, 200);
    assert.match(await feed.text(), /Episode 1/);
    const health = async () => (await (await gw(new Request('https://gw.test/fg/health'))).json()).blocklist;
    assert.equal(await health(), 1, 'health reports the version in force');

    // Five minutes later the gateway looks for a newer list in the background; wait for that check.
    h.served = signed(2, [entry('event', ep1.id)]);
    clock += 301;
    for (let i = 0; i < 50 && (await health()) !== 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await health(), 2);
    const without = await (await gw(new Request(feedUrl))).text();
    assert.doesNotMatch(without, /Episode 1/, 'an event entry takes one episode down');
    assert.match(without, /Episode 2/);
    assert.equal((await download(1)).status, 404);
    assert.equal((await download(2)).status, 302, 'the rest of the show is untouched');

    h.served = signed(3, [entry('event', ep1.id), entry('account', creator.pubkey)]);
    const latest = createGateway({ relays: [relay.url], base: '/fg', appUrl: 'https://app.test/', now: () => T0 + DAY, cacheSeconds: 0, blocklist: { ...blocklist, bundled: undefined } });
    assert.equal((await latest(new Request(feedUrl))).status, 404, 'an account entry takes every show down');

    const actions = audit.recent().filter((r) => r.type === 'action');
    // The episode was refused in the feed and its download, but an entry is recorded at most once an hour.
    assert.deepEqual(actions.map((a) => [a.entry, a.version]), [[entryId(entry('event', ep1.id)), 2], [entryId(entry('account', creator.pubkey)), 3]]);
    const written = JSON.stringify(audit.recent());
    for (const text of [creator.pubkey, ep1.id, 'ep-1', 'gw.test']) assert.ok(!written.includes(text), `the audit log holds no ${text}`);
  } finally {
    await relay.close();
  }
});

test('with a list configured but none in force, the gateway refuses and logs it by default; set to serve, it serves and logs it', async () => {
  const relay = await startDevRelay(7802);
  try {
    relay.events.push(show, ep1, creator.binding);
    const h = host();
    h.served = new Error('list host down');
    const logs: string[] = [];
    const base = { id: ID, issuers: [trusted], url: 'https://lists.test/gateway.json', fetch: h.fetch, log: (m: string) => logs.push(m) };
    const feedUrl = `https://gw.test/fg/podcast/${npubEncode(creator.pubkey)}/list-show.xml`;

    const closed = createGateway({ relays: [relay.url], base: '/fg', appUrl: 'https://app.test/', now: () => T0 + DAY, cacheSeconds: 0, blocklist: base });
    const refused = await closed(new Request(feedUrl));
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('Retry-After'), '60');
    assert.match(await refused.text(), /can't check its blocklist/);
    assert.match(logs.join('\n'), /fetch: list host down/);
    assert.match(logs.join('\n'), /no list is in force, so requests it governs are refused/);
    assert.equal((await (await closed(new Request('https://gw.test/fg/health'))).json()).blocklist, null);

    logs.length = 0;
    const open = createGateway({ relays: [relay.url], base: '/fg', appUrl: 'https://app.test/', now: () => T0 + DAY, cacheSeconds: 0, blocklist: { ...base, whenUnavailable: 'serve' } });
    assert.equal((await open(new Request(feedUrl))).status, 200);
    assert.match(logs.join('\n'), /no list is in force, so requests it governs are served/);

    const plain = createGateway({ relays: [relay.url], base: '/fg', appUrl: 'https://app.test/', now: () => T0 + DAY, cacheSeconds: 0 });
    assert.equal((await plain(new Request(feedUrl))).status, 200, 'without a blocklist configured, nothing changes');
    assert.equal('blocklist' in (await (await plain(new Request('https://gw.test/fg/health'))).json()), false);
  } finally {
    await relay.close();
  }
});

test('signed requests from an account on the list are refused, like the blocked option', async () => {
  const relay = await startDevRelay(7803);
  try {
    const member = actor();
    relay.events.push(member.binding, creator.binding);
    const meld = fakeMeld('A'.repeat(58));
    const listed = signed(1, [entry('account', member.pubkey, { reason: 'courtOrder' })]);
    const gw = createGateway({ relays: [relay.url], base: '/fg', appUrl: 'https://app.test/', fetch: meld.fetch, ramp: MELD_TEST_OPTIONS, now: () => T0 + DAY, blocklist: { id: ID, issuers: [trusted], bundled: listed, log: () => undefined } });
    const order = (who: typeof member) => {
      const url = 'https://gw.test/fg/ramp/order/order-123';
      return gw(new Request(url, { headers: { Authorization: authHeader(who.nostrKey, url, 'GET') } }));
    };
    const refused = await order(member);
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).error, /can’t use this gateway/);
    const other = await order(creator);
    assert.notEqual(other.status, 403, 'other members get through');
    assert.doesNotMatch((await other.json()).error ?? '', /can’t use this gateway/);
  } finally {
    await relay.close();
  }
});

test('the signing tool takes the key from a file or the environment at run time, and never overwrites a key', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fg-list-'));
  try {
    const keyFile = path.join(dir, 'issuer.json');
    const issuerJson = listTool(['keygen', keyFile]);
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    assert.throws(() => listTool(['keygen', keyFile]), /EEXIST/, 'an existing key is never replaced');
    const toolIssuer = JSON.parse(issuerJson) as TrustedIssuer;
    writeFileSync(path.join(dir, 'issuer-public.json'), issuerJson);
    writeFileSync(path.join(dir, 'list.json'), JSON.stringify({ id: ID, version: 7, entries: [{ kind: 'account', value: creator.pubkey, action: 'block', reason: 'csam', basis: '18 USC 2258A' }] }));

    const fromFile = listTool(['sign', path.join(dir, 'list.json'), '--key', keyFile], {}, T0);
    const checked = checkList(fromFile, { id: ID, issuers: [toolIssuer], now: T0 + DAY });
    assert.ok('list' in checked);
    assert.equal(checked.list.version, 7);
    assert.equal(checked.list.expiresAt, T0 + 30 * DAY, 'lists last 30 days unless they say otherwise');
    assert.equal(checked.list.entries[0].addedAt, T0);

    const fromEnv = listTool(['sign', path.join(dir, 'list.json')], { FAIRGROUND_LIST_KEY: readFileSync(keyFile, 'utf8') }, T0);
    writeFileSync(path.join(dir, 'signed.json'), fromEnv);
    assert.match(listTool(['check', path.join(dir, 'signed.json'), path.join(dir, 'issuer-public.json'), ID], {}, T0 + DAY), /^ok: fairground-gateway version 7, 1 entries/);
    assert.throws(() => listTool(['check', path.join(dir, 'signed.json'), path.join(dir, 'issuer-public.json'), ID], {}, T0 + 31 * DAY), /refused \(expired\)/);
    assert.throws(() => listTool(['sign', path.join(dir, 'list.json')], {}), /FAIRGROUND_LIST_KEY/);
    assert.ok(!fromFile.includes(JSON.parse(readFileSync(keyFile, 'utf8')).nostrKey), 'the signed list holds no secret');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
