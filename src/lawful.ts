/**
 * Lawful connections: signed lists of what a Fairground component refuses to serve, show or pay, in one format that the
 * gateway, the app and later tools can share.
 *
 * A list is the JSON content of an addressable event (kind 33481, `d` = the list's id) signed with the project's hybrid
 * Schnorr + ML-DSA-65 signature (pq.ts), so the same document works as a static file and as a relay event. A consumer
 * trusts only the issuers it names, applies a list only when it is for the expected id, unexpired and not older than
 * the one in force, and keeps the last good list when a fetch fails or a list is refused. It keeps an append-only,
 * hash-chained audit log of the versions it applied and the entries it acted on: never content, never who asked.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { getPublicKey, type Event } from 'nostr-tools/pure';
import { KIND } from './kinds.ts';
import { signHybrid, verifyHybrid, type PqKeys } from './pq.ts';
import { tagValue } from './tags.ts';

export const ENTRY_KINDS = ['account', 'event', 'sha256', 'pdq', 'host', 'address', 'region'] as const;
export const ENTRY_ACTIONS = ['block', 'hide', 'refusePayment', 'geoGate'] as const;
export const ENTRY_REASONS = ['csam', 'ncii', 'sanctions', 'copyright', 'courtOrder', 'spam'] as const;
export const RULE_ROLES = ['client', 'gateway', 'relay', 'node', 'payment'] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
export type EntryAction = (typeof ENTRY_ACTIONS)[number];
export type EntryReason = (typeof ENTRY_REASONS)[number];
export type RuleRole = (typeof RULE_ROLES)[number];

export interface ListEntry {
  kind: EntryKind;
  /**
   * 64 lowercase hex characters for `account` (a Nostr public key), `event` (an event id), `sha256` and `pdq`; a
   * lowercase host name for `host`; the address for `address`; an ISO 3166 country or subdivision code for `region`.
   */
  value: string;
  /** The chain of an `address`, e.g. `algorand`. Only addresses have one. */
  chain?: string;
  action: EntryAction;
  reason: EntryReason;
  /** The notice or law behind the entry, e.g. `notice 2026-0012` or `18 USC 2258A`. Never personal data. */
  basis: string;
  addedAt: number;
  appealRef?: string;
}

export interface ListRule {
  /** `*` or an ISO 3166 country or subdivision code. */
  jurisdiction: string;
  role: RuleRole;
  action: EntryAction;
  effectiveFrom: number;
}

export interface List {
  id: string;
  /** Goes up with every list issued under this id; consumers refuse a lower one. */
  version: number;
  issuedAt: number;
  expiresAt: number;
  /** The Nostr public key (hex) that signed the list. */
  issuer: string;
  /** `*` or the ISO 3166 country codes the list is meant for. */
  scope: string[];
  entries: ListEntry[];
  /** Carried for consumers that act by jurisdiction and role; the gateway acts on entries only. */
  rules: ListRule[];
}

/** An issuer a consumer trusts: its Nostr public key (hex) and ML-DSA-65 public key (base64), pinned in its settings. */
export interface TrustedIssuer {
  pubkey: string;
  pqKey: string;
  name?: string;
}

export const LIST_LIMITS = { bytes: 10_000_000, entries: 50_000, rules: 1_000 };

const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COUNTRY = /^[A-Z]{2}$/;
const REGION = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CHAIN = /^[a-z0-9-]{1,32}$/;
const ADDRESS = /^[A-Za-z0-9:_-]{1,128}$/;

const time = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const oneOf = <T extends string>(options: readonly T[], v: unknown): v is T => (options as readonly unknown[]).includes(v);
const shown = (v: unknown) => String(v).slice(0, 40);

function entryProblem(x: unknown): string | undefined {
  if (!x || typeof x !== 'object') return 'an entry is not an object';
  const e = x as Record<string, unknown>;
  if (!oneOf(ENTRY_KINDS, e.kind)) return `unknown entry kind ${shown(e.kind)}`;
  if (!oneOf(ENTRY_ACTIONS, e.action)) return `unknown action ${shown(e.action)}`;
  if (!oneOf(ENTRY_REASONS, e.reason)) return `unknown reason ${shown(e.reason)}`;
  if (typeof e.value !== 'string') return 'an entry has no value';
  if (!text(e.basis, 200)) return 'an entry has no basis';
  if (!time(e.addedAt)) return 'an entry has no time added';
  if (e.appealRef !== undefined && !text(e.appealRef, 200)) return 'an appeal reference is malformed';
  if (e.kind === 'address') {
    return typeof e.chain === 'string' && CHAIN.test(e.chain) && ADDRESS.test(e.value) ? undefined : 'an address entry needs a chain and an address';
  }
  if (e.chain !== undefined) return 'only address entries have a chain';
  const ok = e.kind === 'host' ? HOST.test(e.value) : e.kind === 'region' ? REGION.test(e.value) : HEX64.test(e.value);
  return ok ? undefined : `a ${e.kind} entry has a malformed value`;
}

function ruleProblem(x: unknown): string | undefined {
  const r = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const place = r.jurisdiction === '*' || (typeof r.jurisdiction === 'string' && REGION.test(r.jurisdiction));
  return place && oneOf(RULE_ROLES, r.role) && oneOf(ENTRY_ACTIONS, r.action) && time(r.effectiveFrom) ? undefined : 'a rule is malformed';
}

/** Why a value isn't a well-formed list, or undefined when it is. Unknown kinds, actions and reasons are refused. */
export function listProblem(x: unknown): string | undefined {
  if (!x || typeof x !== 'object') return 'not an object';
  const l = x as Record<string, unknown>;
  if (typeof l.id !== 'string' || !ID.test(l.id)) return 'malformed id';
  if (!Number.isSafeInteger(l.version) || (l.version as number) < 1) return 'malformed version';
  if (!time(l.issuedAt) || !time(l.expiresAt) || l.expiresAt <= l.issuedAt) return 'malformed issue or expiry time';
  if (typeof l.issuer !== 'string' || !HEX64.test(l.issuer)) return 'malformed issuer';
  if (!Array.isArray(l.scope) || !l.scope.length || !l.scope.every((s) => s === '*' || (typeof s === 'string' && COUNTRY.test(s)))) return 'malformed scope';
  if (!Array.isArray(l.entries) || l.entries.length > LIST_LIMITS.entries) return 'entries missing or too many';
  if (!Array.isArray(l.rules) || l.rules.length > LIST_LIMITS.rules) return 'rules missing or too many';
  for (const e of l.entries) {
    const problem = entryProblem(e);
    if (problem) return problem;
  }
  for (const r of l.rules) {
    const problem = ruleProblem(r);
    if (problem) return problem;
  }
  return undefined;
}

/** Signs a list as its issuer. Throws on a list that consumers would refuse as malformed. */
export function signList(list: Omit<List, 'issuer'>, nostrKey: Uint8Array, pq: PqKeys): Event {
  const full: List = { ...list, issuer: getPublicKey(nostrKey) };
  const problem = listProblem(full);
  if (problem) throw new Error(`list: ${problem}`);
  const content = JSON.stringify(full);
  if (utf8ToBytes(content).length > LIST_LIMITS.bytes) throw new Error('list: too large');
  return signHybrid({ kind: KIND.lawfulList, created_at: full.issuedAt, tags: [['d', full.id]], content }, nostrKey, pq);
}

export type ListProblem = 'malformed' | 'issuer' | 'signature' | 'id' | 'expired';
export type ListCheck = { list: List; hash: string } | { problem: ListProblem; detail: string };

/**
 * Checks a signed list (the event, or its JSON) as every consumer must: a list event from a trusted issuer whose
 * Schnorr and ML-DSA-65 signatures both verify, whose content is a well-formed list naming that issuer, for the
 * expected id, and not yet expired. `hash` is the SHA-256 of the content.
 */
export function checkList(doc: unknown, opts: { id: string; issuers: TrustedIssuer[]; now: number }): ListCheck {
  let ev: Event;
  try {
    // A plain copy, so no verification result cached on the object (nostr-tools keeps one) is trusted.
    ev = JSON.parse(typeof doc === 'string' ? doc : JSON.stringify(doc));
  } catch {
    return { problem: 'malformed', detail: 'not JSON' };
  }
  if (!ev || typeof ev !== 'object' || ev.kind !== KIND.lawfulList || typeof ev.content !== 'string' || !Array.isArray(ev.tags)) {
    return { problem: 'malformed', detail: 'not a list event' };
  }
  const issuer = opts.issuers.find((i) => i.pubkey === ev.pubkey);
  if (!issuer) return { problem: 'issuer', detail: 'signed by an issuer that is not trusted' };
  let signed: boolean;
  try {
    signed = verifyHybrid(ev, base64.decode(issuer.pqKey));
  } catch {
    signed = false;
  }
  if (!signed) return { problem: 'signature', detail: 'the signatures do not verify' };
  let list: List;
  try {
    list = JSON.parse(ev.content);
  } catch {
    return { problem: 'malformed', detail: 'the content is not JSON' };
  }
  const problem = listProblem(list);
  if (problem) return { problem: 'malformed', detail: problem };
  if (list.issuer !== ev.pubkey) return { problem: 'issuer', detail: 'the list names another issuer' };
  if (list.id !== tagValue(ev, 'd') || list.issuedAt !== ev.created_at) return { problem: 'malformed', detail: 'the event and the list disagree' };
  if (list.id !== opts.id) return { problem: 'id', detail: `list ${list.id}, expected ${opts.id}` };
  if (list.expiresAt <= opts.now) return { problem: 'expired', detail: `version ${list.version} expired at ${list.expiresAt}` };
  return { list, hash: bytesToHex(sha256(utf8ToBytes(ev.content))) };
}

/** A short, stable id for an entry, for audit records. */
export const entryId = (e: ListEntry): string =>
  bytesToHex(sha256(utf8ToBytes(JSON.stringify([e.kind, e.chain ?? '', e.value, e.action]))).slice(0, 16));

export interface AppliedList {
  list: List;
  hash: string;
  /** The first entry for this value with one of these actions, if any. */
  find(kind: EntryKind, value: string, actions: readonly EntryAction[], chain?: string): ListEntry | undefined;
}

function indexed(list: List, hash: string): AppliedList {
  const key = (kind: string, value: string, chain = '') => `${kind}\n${chain}\n${value}`;
  const index = new Map<string, ListEntry[]>();
  for (const e of list.entries) {
    const k = key(e.kind, e.value, e.chain);
    const found = index.get(k);
    if (found) found.push(e);
    else index.set(k, [e]);
  }
  return { list, hash, find: (kind, value, actions, chain) => index.get(key(kind, value, chain))?.find((e) => actions.includes(e.action)) };
}

export type AuditType = 'applied' | 'rejected' | 'stale' | 'unavailable' | 'action';

export interface AuditRecord {
  seq: number;
  at: number;
  /** The previous record's id; 64 zeros for the first. */
  prev: string;
  type: AuditType;
  list: string;
  version?: number;
  /** SHA-256 of the applied list's content. */
  hash?: string;
  /** `entryId` of the entry acted on. */
  entry?: string;
  action?: string;
  reason?: string;
  /** SHA-256 over the fields above, which the next record's `prev` repeats. */
  id: string;
}

export type AuditInput = Omit<AuditRecord, 'seq' | 'prev' | 'id'>;

const AUDIT_FIELDS = ['seq', 'at', 'prev', 'type', 'list', 'version', 'hash', 'entry', 'action', 'reason'] as const;
const GENESIS = '0'.repeat(64);
const recordId = (r: Omit<AuditRecord, 'id'>) => bytesToHex(sha256(utf8ToBytes(JSON.stringify(AUDIT_FIELDS.map((f) => r[f] ?? null)))));

/**
 * The position of the first record that breaks the chain, or -1 when each record's id matches its fields and names
 * the record before it. A chain can't show records removed from its end: compare the last id with a copy kept elsewhere.
 */
export function auditBreak(records: AuditRecord[]): number {
  let prev = GENESIS;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r || typeof r !== 'object' || r.seq !== i + 1 || r.prev !== prev || r.id !== recordId(r)) return i;
    prev = r.id;
  }
  return -1;
}

export interface AuditLog {
  append(record: AuditInput): AuditRecord;
  /** The highest version of a list applied so far, with its hash, so a restart never goes below it. */
  highest(list: string): { version: number; hash: string } | undefined;
  /** The latest records, oldest first; at most 1,000 are kept in memory. */
  recent(): readonly AuditRecord[];
}

/**
 * An append-only, hash-chained audit log. `existing` is what was written before, one JSON record per line, and must
 * chain or this throws. `write` persists each new line before it counts, e.g. by appending it to a file
 * (gateway/audit-file.ts).
 */
export function createAuditLog(opts: { existing?: string; write?: (line: string) => void } = {}): AuditLog {
  let records: AuditRecord[];
  try {
    records = (opts.existing ?? '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    throw new Error('audit log: a line is not JSON');
  }
  const broken = auditBreak(records);
  if (broken >= 0) throw new Error(`audit log: record ${broken + 1} does not chain to the one before`);
  const highest = new Map<string, { version: number; hash: string }>();
  const note = (r: AuditRecord) => {
    if (r.type === 'applied' && r.version !== undefined && r.hash && r.version >= (highest.get(r.list)?.version ?? 0)) highest.set(r.list, { version: r.version, hash: r.hash });
  };
  records.forEach(note);
  const recent = records.slice(-1000);
  let last = records.at(-1);
  return {
    append(input) {
      const fields = {
        seq: (last?.seq ?? 0) + 1, at: input.at, prev: last?.id ?? GENESIS, type: input.type, list: input.list,
        version: input.version, hash: input.hash, entry: input.entry, action: input.action, reason: input.reason,
      };
      const record: AuditRecord = { ...fields, id: recordId(fields) };
      opts.write?.(JSON.stringify(record));
      last = record;
      recent.push(record);
      if (recent.length > 1000) recent.shift();
      note(record);
      return record;
    },
    highest: (list) => highest.get(list),
    recent: () => recent,
  };
}

export interface ListSourceOptions {
  /** The list id this consumer applies; a list signed for another id is refused. */
  id: string;
  issuers: TrustedIssuer[];
  /** Where newer versions are fetched from. */
  url?: string;
  /** A signed list shipped with the deployment (the event or its JSON), in force from the start if it checks out. */
  bundled?: unknown;
  /** How often to look for a newer list, in seconds (default 300). With no list in force, every 30 seconds. */
  refreshSeconds?: number;
  /**
   * While no list is in force (none configured loaded, or every one was refused): `refuse` (the default) refuses
   * what the list governs; `serve` serves it. Either way it is logged, at most once a minute.
   */
  whenUnavailable?: 'refuse' | 'serve';
  /** Where applied versions, refusals and actions are recorded. */
  audit?: AuditLog;
  /** Where problems are reported (default `console.warn`). */
  log?: (message: string) => void;
  fetch?: typeof fetch;
  /** Unix seconds. */
  now?: () => number;
}

export interface ListSource {
  /** The list in force, after starting a check for a newer one if due; waits for the check only when none is in force. */
  ready(): Promise<AppliedList | undefined>;
  /** Fetches the list now. */
  refresh(): Promise<void>;
  /** Whether requests the list governs are refused while no list is in force. */
  readonly refusesWithoutList: boolean;
  /** Records that an entry was acted on: at most once an hour for each entry and action. */
  acted(entry: ListEntry): void;
  /** Logs and records that a request met no list in force: at most once a minute. */
  unavailable(): void;
}

const FETCH_TIMEOUT_MS = 5000;

async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error('the list is too large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(all);
}

/**
 * Keeps a signed list in force: the bundled one at the start, then newer versions from `url`. A list that is
 * malformed, from an untrusted issuer, badly signed, for another id, expired, older than the one in force, or a
 * different list under the same version is refused, logged and recorded, and the last good list stays in force. So
 * does a failed fetch. A list that expires while no newer one can be loaded stays in force (it only ever blocks),
 * logged once an hour. The highest version in the audit log is the floor after a restart.
 */
export function createListSource(opts: ListSourceOptions): ListSource {
  const clock = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const log = opts.log ?? ((message: string) => console.warn(message));
  const fetchImpl = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const every = opts.refreshSeconds ?? 300;
  const refuses = opts.whenUnavailable !== 'serve';
  const lastTime = new Map<string, number>();
  /** True at most once per `seconds` for each key. */
  const due = (key: string, seconds: number) => {
    const t = clock();
    if (t - (lastTime.get(key) ?? -Infinity) < seconds) return false;
    lastTime.set(key, t);
    return true;
  };
  const record = (r: Omit<AuditInput, 'at' | 'list'>) => {
    try {
      opts.audit?.append({ at: clock(), list: opts.id, ...r });
    } catch (e) {
      log(`blocklist ${opts.id}: the audit log could not be written (${e instanceof Error ? e.message : String(e)})`);
    }
  };
  const floor = opts.audit?.highest(opts.id);
  let current: AppliedList | undefined;
  let lastAttempt = -Infinity;
  let inflight: Promise<void> | undefined;

  function refuse(problem: string, detail: string, from: string, version?: number) {
    if (!due(`refused\n${problem}\n${detail}`, 3600)) return;
    log(`blocklist ${opts.id}: refused the list from ${from} (${problem}: ${detail}); ${current ? `keeping version ${current.list.version}` : 'no list is in force'}`);
    record({ type: 'rejected', version, reason: problem });
  }

  function offer(doc: unknown, from: string) {
    const checked = checkList(doc, { id: opts.id, issuers: opts.issuers, now: clock() });
    if ('problem' in checked) return refuse(checked.problem, checked.detail, from);
    const { list, hash } = checked;
    const have = current ? { version: current.list.version, hash: current.hash } : floor;
    if (have && list.version < have.version) return refuse('rollback', `version ${list.version} is older than ${have.version}`, from, list.version);
    if (have && list.version === have.version) {
      if (hash !== have.hash) return refuse('conflict', `a different list with version ${list.version}`, from, list.version);
      if (current) return;
    }
    current = indexed(list, hash);
    log(`blocklist ${opts.id}: applied version ${list.version} from ${from} (${list.entries.length} entries)`);
    record({ type: 'applied', version: list.version, hash });
  }

  async function refresh(): Promise<void> {
    if (!opts.url) return;
    lastAttempt = clock();
    let body: string;
    try {
      const res = await fetchImpl(opts.url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${res.status}`);
      }
      body = await readCapped(res, LIST_LIMITS.bytes);
    } catch (e) {
      return refuse('fetch', e instanceof Error ? e.message : String(e), opts.url);
    }
    offer(body, opts.url);
  }

  if (opts.bundled !== undefined) offer(opts.bundled, 'the bundled file');

  return {
    async ready() {
      const t = clock();
      if (opts.url && !inflight && t - lastAttempt >= (current ? every : 30)) {
        inflight = refresh()
          .catch((e) => refuse('error', e instanceof Error ? e.message : String(e), opts.url!))
          .finally(() => {
            inflight = undefined;
          });
      }
      if (!current && inflight) await inflight;
      if (current && current.list.expiresAt <= t && due('stale', 3600)) {
        log(`blocklist ${opts.id}: version ${current.list.version} expired and no newer list could be loaded; it stays in force`);
        record({ type: 'stale', version: current.list.version });
      }
      return current;
    },
    refresh,
    refusesWithoutList: refuses,
    acted(entry) {
      const id = entryId(entry);
      if (due(`acted\n${id}\n${entry.action}`, 3600)) record({ type: 'action', version: current?.list.version, entry: id, action: entry.action });
    },
    unavailable() {
      if (!due('unavailable', 60)) return;
      log(`blocklist ${opts.id}: no list is in force, so requests it governs are ${refuses ? 'refused' : 'served'}`);
      record({ type: 'unavailable', reason: refuses ? 'refused' : 'served' });
    },
  };
}
