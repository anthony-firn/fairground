/**
 * Private messages (NIP-17): each message is sealed and gift-wrapped separately for the recipient and for the sender,
 * so relays see neither the content nor who is talking to whom. Orders, quotes and status updates ride along as a
 * `fairground` tag, with readable text for other Nostr apps.
 *
 * Version 2 (src/pqdm.ts) puts the seal in a hybrid post-quantum wrap. This app reads both versions. It sends version 2
 * only when built with VITE_PQ_DMS=prefer or require (DEFAULT_DM_MODE, `v1`, otherwise), and only then publishes its
 * own message key.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import * as nip59 from 'nostr-tools/nip59';
import { finalizeEvent, getEventHash, type Event } from 'nostr-tools/pure';
import { DEFAULT_DM_MODE } from '@core/defaults.ts';
import { KIND } from '@core/kinds.ts';
import { chooseVersion, createDmKeyEvent, createRumor, dmMode, DmKeyring, isV2, openWrap, resolveDmKey, senderCheck, wrapV2, type DmPublicKey } from '@core/pqdm.ts';
import type { Account } from './account.ts';
import { pqKeys } from './data.ts';
import { publish, publishTo, query, relays, subscribe } from './net.ts';
import { load, save } from './storage.ts';

export interface Message {
  id: string;
  from: string;
  to: string;
  text: string;
  at: number;
  /** Parsed `fairground` payload, if any: an order, quote or order update. */
  data?: unknown;
  /** Sent or received as version 2 (post-quantum). */
  pq?: boolean;
}

/** Fixed when the app is built. */
const MODE = dmMode(import.meta.env.VITE_PQ_DMS, DEFAULT_DM_MODE);

const keyrings = new Map<string, DmKeyring>();
/** This account's message keys (from the post-quantum seed in its backup code). */
function keyring(account: Account): DmKeyring {
  let ring = keyrings.get(account.pubkey);
  if (!ring) keyrings.set(account.pubkey, (ring = new DmKeyring(hexToBytes(account.pqSeed))));
  return ring;
}

/** The highest key epoch seen per correspondent: once seen, their messages never go out the older way by accident. */
const PINS = 'dmKeyPins';
function pinned(pubkey: string): number | undefined {
  const pins = load<Record<string, number>>(PINS, {});
  return Number.isInteger(pins[pubkey]) ? pins[pubkey] : undefined;
}

async function messageKey(pubkey: string): Promise<DmPublicKey | undefined> {
  const [events, pqKeyOf] = await Promise.all([query({ kinds: [KIND.dmKey], authors: [pubkey] }, 3000), pqKeys([pubkey])]);
  const key = resolveDmKey(events, pubkey, pqKeyOf);
  if (key && key.epoch > (pinned(pubkey) ?? -1)) save(PINS, { ...load<Record<string, number>>(PINS, {}), [pubkey]: key.epoch });
  return key;
}

/**
 * Publishes this account's message key, signed with its post-quantum key, unless the relays already have it. Follows
 * the highest epoch this account has published from any device.
 */
async function announceMessageKey(account: Account): Promise<void> {
  const ring = keyring(account);
  const own = await messageKey(account.pubkey);
  if (own) ring.epoch = Math.max(ring.epoch, own.epoch);
  const mine = await ring.current();
  if (own && bytesToHex(own.id) === bytesToHex(mine.id)) return;
  await publish(createDmKeyEvent(account.nostrKey, account.pq, mine));
}

const messages = new Map<string, Message>();
const listeners = new Set<() => void>();
let version = 0;
const notify = () => {
  version++;
  listeners.forEach((l) => l());
};

/** Where to deliver messages for `pubkey`: their NIP-17 relays, else their relay list, else ours. */
async function inboxRelays(pubkey: string): Promise<string[]> {
  const [dm] = (await query({ kinds: [10050], authors: [pubkey], limit: 1 }, 3000)).sort((a, b) => b.created_at - a.created_at);
  const listed = dm?.tags.filter((t) => t[0] === 'relay' && /^wss?:\/\//.test(t[1] ?? '')).map((t) => t[1]) ?? [];
  if (listed.length) return listed.slice(0, 4);
  const [general] = (await query({ kinds: [10002], authors: [pubkey], limit: 1 }, 3000)).sort((a, b) => b.created_at - a.created_at);
  const read = general?.tags.filter((t) => t[0] === 'r' && t[1] && t[2] !== 'write').map((t) => t[1]) ?? [];
  return read.length ? read.slice(0, 4) : relays();
}

export async function sendMessage(account: Account, to: string, text: string, data?: unknown): Promise<void> {
  const tags = [['p', to]];
  if (data !== undefined) tags.push(['fairground', JSON.stringify(data)]);
  const rumor = { kind: 14, content: text, tags, created_at: Math.floor(Date.now() / 1000) };
  const key = MODE === 'v1' ? undefined : await messageKey(to);
  const v2 = chooseVersion(MODE, key, pinned(to)) === 2;
  let forThem: Event, forMe: Event;
  if (v2 && key) {
    const sealed = createRumor(rumor, account.nostrKey);
    forThem = await wrapV2(sealed, account, key);
    forMe = await wrapV2(sealed, account, { pubkey: account.pubkey, ...(await keyring(account).current()) });
  } else {
    forThem = nip59.wrapEvent(rumor, account.nostrKey, to);
    forMe = nip59.wrapEvent(rumor, account.nostrKey, account.pubkey);
  }
  await publishTo(await inboxRelays(to), forThem);
  await publishTo(relays(), forMe).catch(() => undefined);
  remember({ id: forMe.id, pubkey: account.pubkey, created_at: rumor.created_at, kind: 14, tags, content: text }, account.pubkey, v2);
}

function remember(rumor: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string }, me: string, pq = false) {
  if (rumor.kind !== 14) return;
  const to = rumor.tags.find((t) => t[0] === 'p')?.[1] ?? me;
  const key = `${rumor.pubkey}:${rumor.created_at}:${rumor.content}`;
  if ([...messages.values()].some((m) => `${m.from}:${m.at}:${m.text}` === key)) return;
  let data: unknown;
  try {
    const raw = rumor.tags.find((t) => t[0] === 'fairground')?.[1];
    data = raw ? JSON.parse(raw) : undefined;
  } catch {
    data = undefined;
  }
  messages.set(rumor.id, { id: rumor.id, from: rumor.pubkey, to, text: rumor.content.slice(0, 5000), at: rumor.created_at, data, pq });
  notify();
}

/** A version 2 message: dropped if it does not open, or if its sender's post-quantum signature does not check out. */
async function receiveV2(wrap: Event, account: Account): Promise<void> {
  const opened = await openWrap(wrap, { nostrKey: account.nostrKey, pubkey: account.pubkey, keyFor: (id) => keyring(account).find(id) });
  if (senderCheck(opened, await pqKeys([opened.rumor.pubkey])) === 'invalid') return;
  const rumor = opened.rumor;
  // A rumor's id is whatever its sender wrote: key it by its hash so no one can replace another message.
  remember({ ...rumor, id: getEventHash(rumor) }, account.pubkey, true);
}

let started = false;

/** Starts receiving this account's messages; relays that require it get a NIP-42 sign-in. */
export function startInbox(account: Account): () => void {
  if (started) return () => undefined;
  started = true;
  if (MODE !== 'v1') announceMessageKey(account).catch(() => undefined);
  const onauth = async (evt: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(evt, account.nostrKey);
  const stop = subscribe({ kinds: [1059], '#p': [account.pubkey] }, (wrap: Event) => {
    if (isV2(wrap)) {
      receiveV2(wrap, account).catch(() => undefined);
      return;
    }
    try {
      const rumor = nip59.unwrapEvent(wrap, account.nostrKey);
      // A rumor's id is whatever its sender wrote: key it by its hash so no one can replace another message.
      remember({ ...rumor, id: getEventHash(rumor) }, account.pubkey);
    } catch {
      // Not for us, or tampered with.
    }
  }, undefined, { onauth });
  return () => {
    started = false;
    stop();
  };
}

export function useMessages(): Message[] {
  useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => version);
  const [list, setList] = useState<Message[]>([]);
  useEffect(() => {
    setList([...messages.values()].sort((a, b) => a.at - b.at));
  }, [version]);
  return list;
}
