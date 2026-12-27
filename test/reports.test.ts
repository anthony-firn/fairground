import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bytesToHex } from '@noble/hashes/utils.js';
import { npubEncode } from 'nostr-tools/nip19';
import * as nip59 from 'nostr-tools/nip59';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import {
  addTickets, inboxKey, messageRumor, openReport, parseReport, PRIVATE_ONLY, REPORT_REASONS, reportRoute, TICKET_HOURS, wrapReport,
  type PrivateReport, type Ticket,
} from '../src/reports.ts';
import { startDevRelay } from '../tools/dev-relay.ts';
import { run as inboxTool } from '../tools/report-inbox.ts';
import { actor } from './helpers.ts';

const T0 = 1_790_000_000;
const inboxSecret = generateSecretKey();
const inbox = getPublicKey(inboxSecret);
const reporter = actor();
const offender = actor();
const post = { id: 'ab'.repeat(32), kind: 1 };
const csam: PrivateReport = { type: 'fairground/report', reason: 'csam', target: { pubkey: offender.pubkey, event: post } };

test('a report reaches only the moderators: relays see neither the reporter nor what was reported', () => {
  const wrap = wrapReport(csam, reporter.nostrKey, inbox, T0);
  assert.equal(wrap.kind, 1059);
  assert.deepEqual(wrap.tags, [['p', inbox]], 'relays see only that someone sent the moderators something');
  assert.notEqual(wrap.pubkey, reporter.pubkey);
  for (const text of ['csam', post.id, offender.pubkey, reporter.pubkey]) assert.ok(!JSON.stringify(wrap).includes(text), `the wrap does not show ${text}`);

  const opened = openReport(wrap, inboxSecret);
  assert.deepEqual(opened?.report, csam);
  assert.equal(opened?.from, reporter.pubkey, 'the moderators can answer the reporter');
  assert.equal(opened?.at, T0);
  assert.equal(openReport(wrap, generateSecretKey()), undefined, 'no other key opens it');
  const forwarded = nip59.wrapEvent(messageRumor(offender.pubkey, 'Report', csam), reporter.nostrKey, inbox);
  assert.equal(openReport(forwarded, inboxSecret), undefined, 'a report addressed to someone else, wrapped for the inbox, is not one');
  // A private message that is not a report, or a report with junk in it, makes no ticket.
  assert.equal(openReport(nip59.wrapEvent(messageRumor(inbox, 'hello'), reporter.nostrKey, inbox), inboxSecret), undefined);
  assert.equal(openReport(nip59.wrapEvent(messageRumor(inbox, 'x', { ...csam, reason: 'nope' }), reporter.nostrKey, inbox), inboxSecret), undefined);
});

test('child abuse and intimate-image reports are never public; other reports stay public as before', () => {
  assert.deepEqual([...PRIVATE_ONLY].sort(), ['csam', 'ncii']);
  for (const reason of REPORT_REASONS) {
    assert.deepEqual(reportRoute(reason, true), { private: true, public: !PRIVATE_ONLY.has(reason) }, reason);
    assert.equal(reportRoute(reason, false).private, false, 'private reports are off without the moderators\' key');
  }
  assert.deepEqual(reportRoute('csam', false), { private: false, public: false });
  assert.deepEqual(reportRoute('spam', false), { private: false, public: true }, 'with the feature off, reports are public as today');
  assert.equal(inboxKey(undefined), undefined, 'off by default');
  assert.equal(inboxKey(''), undefined);
  assert.equal(inboxKey('not a key'), undefined);
  assert.equal(inboxKey(inbox), inbox);
  assert.equal(inboxKey(npubEncode(inbox)), inbox);
});

test('reports are checked and copied without anything extra; message reports carry only what the reporter sends', () => {
  const messages = { type: 'fairground/report', reason: 'ncii', target: { pubkey: offender.pubkey, messages: [{ text: 'a link', at: T0 }] }, note: 'my photo' };
  assert.deepEqual(parseReport({ ...messages, extra: 'x', target: { ...messages.target, extra: 1 } }), messages);
  assert.equal(parseReport({ ...csam, reason: 'other-reason' }), undefined);
  assert.equal(parseReport({ ...csam, target: { pubkey: 'npub1x' } }), undefined);
  assert.equal(parseReport({ ...csam, target: { ...csam.target, event: { id: 'short', kind: 1 } } }), undefined);
  assert.equal(parseReport({ ...messages, target: { ...messages.target, messages: Array(11).fill({ text: 'x', at: T0 }) } }), undefined);
  assert.equal(parseReport({ ...messages, note: 'x'.repeat(2001) }), undefined);
});

test('each report becomes one ticket, due 48 hours after it arrived', () => {
  const one = openReport(wrapReport(csam, reporter.nostrKey, inbox, T0), inboxSecret)!;
  let tickets: Ticket[] = addTickets([], [one], T0 + 600);
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].receivedAt, T0, 'the clock starts when the reporter sent it, if the inbox saw it later');
  assert.equal(tickets[0].dueAt, T0 + TICKET_HOURS * 3600);
  assert.equal(tickets[0].status, 'open');
  tickets = addTickets(tickets, [one], T0 + 7200);
  assert.equal(tickets.length, 1, 'the same report fetched again is the same ticket');
  const ahead = openReport(wrapReport(csam, reporter.nostrKey, inbox, T0 + 99_999), inboxSecret)!;
  assert.equal(addTickets([], [ahead], T0).at(0)?.receivedAt, T0, 'a reporter clock running ahead cannot push the due time back');
});

test('the inbox tool pulls reports from relays into tickets, prints no reported text, and closes tickets', async () => {
  const relay = await startDevRelay(7804);
  const dir = mkdtempSync(path.join(tmpdir(), 'fg-inbox-'));
  try {
    const ncii: PrivateReport = { type: 'fairground/report', reason: 'ncii', target: { pubkey: offender.pubkey, messages: [{ text: 'secret-photo-link', at: T0 }] } };
    relay.events.push(wrapReport(ncii, reporter.nostrKey, inbox, T0), wrapReport(csam, reporter.nostrKey, offender.pubkey, T0));
    const tickets = path.join(dir, 'tickets.json');
    const env = { FAIRGROUND_REPORT_KEY: JSON.stringify({ nostrKey: bytesToHex(inboxSecret) }) };
    const out = await inboxTool(['pull', tickets, '--relay', relay.url], env, T0 + 3600);
    assert.match(out, /^[0-9a-f]{12} {2}due .+ \(47h left\) {2}ncii {2}1 messages from npub1/);
    assert.equal(out.split('\n').length, 1, 'a wrap for another key is not this inbox\'s');
    assert.ok(!out.includes('secret-photo-link'), 'the summary never prints what was reported');
    assert.equal(statSync(tickets).mode & 0o777, 0o600, 'only the operator can read the tickets');
    const file = JSON.parse(readFileSync(tickets, 'utf8')) as { tickets: Ticket[]; pulledAt: number };
    assert.equal(file.tickets.length, 1);
    assert.equal(file.tickets[0].dueAt, T0 + 48 * 3600);
    assert.equal(file.pulledAt, T0 + 3600);

    await inboxTool(['pull', tickets, '--relay', relay.url], env, T0 + 7200);
    assert.equal((JSON.parse(readFileSync(tickets, 'utf8')) as { tickets: Ticket[] }).tickets.length, 1, 'pulling again adds nothing twice');
    assert.match(await inboxTool(['pull', tickets, '--relay', relay.url], env, T0 + 49 * 3600), /OVERDUE/);
    assert.match(await inboxTool(['close', tickets, file.tickets[0].id.slice(0, 12)], env, T0 + 50 * 3600), /^closed /);
    assert.equal(await inboxTool(['pull', tickets, '--relay', relay.url], env, T0 + 50 * 3600), 'no open tickets');
    await assert.rejects(inboxTool(['pull', tickets, '--relay', relay.url], {}), /FAIRGROUND_REPORT_KEY/);

    const keyFile = path.join(dir, 'inbox.json');
    assert.match(await inboxTool(['keygen', keyFile]), /^VITE_REPORT_INBOX=[0-9a-f]{64}\nnpub1/);
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    await assert.rejects(inboxTool(['keygen', keyFile]), /EEXIST/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await relay.close();
  }
});
