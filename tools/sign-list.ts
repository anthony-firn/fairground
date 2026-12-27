/**
 * Makes and checks the signed blocklists the gateway applies (src/lawful.ts). The issuer key is read at run time from a
 * file or an environment variable and is never written anywhere else; keep it out of the repository.
 *
 *   node tools/sign-list.ts keygen <key-file>                   # once: writes a new issuer key, prints the issuer to trust
 *   node tools/sign-list.ts sign <list.json> --key <key-file>   # or FAIRGROUND_LIST_KEY="$(cat <key-file>)"; prints the signed list
 *   node tools/sign-list.ts check <signed.json> <issuer.json> <list id>
 *
 * list.json holds `id`, `version` (higher than the last one published, by less than ten billion) and `entries` (each
 * with `kind`, `value`, `action`, `reason` and `basis`, and optionally `chain`, `addedAt`, `appealRef` and `blind`);
 * optionally `scope` (default ["*"]), `rules` (default []), `issuedAt` (default now), `expiresAt` (default 30 days
 * after issue) and `blindAll`. Only these fields are copied into the signed list.
 *
 * Entries for child sexual abuse (`csam`) and intimate images (`ncii`) are always blinded: the signed list carries a
 * salted SHA-256 of the value, with a new random salt each time, not the value in clear. Set `blind: true` on an
 * entry, or `blindAll: true` on the list, to blind others. list.json holds the values in clear, so it stays private
 * like the key. Blinding only stops casual reading: ids can be collected by crawling relays and hashed, so a signed
 * list with csam or ncii entries must also be hosted privately until blinding uses a secret key.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { base64 } from '@scure/base';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { BLINDED_REASONS, blindValue, checkList, entryProblem, signList, type List, type ListEntry, type TrustedIssuer } from '../src/lawful.ts';
import { generatePqKeys } from '../src/pq.ts';
import { now } from '../src/tags.ts';

/** The same key file format as the CPI publisher's (tools/publish-index.ts). */
interface KeyFile {
  nostrKey: string;
  pqSeed: string;
}

const DAYS_VALID = 30;
const HEX64 = /^[0-9a-f]{64}$/;

const issuerOf = (key: KeyFile): TrustedIssuer => ({
  pubkey: getPublicKey(hexToBytes(key.nostrKey)),
  pqKey: base64.encode(generatePqKeys(hexToBytes(key.pqSeed)).publicKey),
});

function readKey(args: string[], env: Record<string, string | undefined>): KeyFile {
  const at = args.indexOf('--key');
  const raw = at >= 0 ? readFileSync(args[at + 1], 'utf8') : env.FAIRGROUND_LIST_KEY;
  if (!raw) throw new Error('give the issuer key with --key <key-file> or FAIRGROUND_LIST_KEY');
  let key: Partial<KeyFile>;
  try {
    key = JSON.parse(raw);
  } catch {
    throw new Error('the issuer key is not JSON');
  }
  if (!HEX64.test(key.nostrKey ?? '') || !HEX64.test(key.pqSeed ?? '')) throw new Error('the issuer key needs nostrKey and pqSeed');
  return key as KeyFile;
}

/** Runs one command and returns what it prints. Throws with the reason when it can't. */
export function run(args: string[], env: Record<string, string | undefined> = process.env, at = now()): string {
  const [command, ...rest] = args;
  if (command === 'keygen' && rest.length === 1) {
    const key: KeyFile = { nostrKey: bytesToHex(generateSecretKey()), pqSeed: bytesToHex(randomBytes(32)) };
    // `wx` never overwrites a key that already exists; only the owner can read the file.
    writeFileSync(rest[0], `${JSON.stringify(key)}\n`, { flag: 'wx', mode: 0o600 });
    return JSON.stringify(issuerOf(key));
  }
  if (command === 'sign' && rest[0] && !rest[0].startsWith('--')) {
    const key = readKey(rest, env);
    const input = JSON.parse(readFileSync(rest[0], 'utf8')) as Partial<List> & { blindAll?: boolean; entries?: (ListEntry & { blind?: boolean })[] };
    const issuedAt = input.issuedAt ?? at;
    const salt = bytesToHex(randomBytes(32));
    const entries = (Array.isArray(input.entries) ? input.entries : []).map((e, i) => {
      if (e && typeof e === 'object' && ('blinded' in e || 'salt' in input)) throw new Error('list.json holds values in clear; the tool blinds them');
      const entry: ListEntry = {
        kind: e?.kind, value: e?.value, ...(e?.chain !== undefined ? { chain: e.chain } : {}), action: e?.action, reason: e?.reason,
        basis: e?.basis, addedAt: e?.addedAt ?? issuedAt, ...(e?.appealRef !== undefined ? { appealRef: e.appealRef } : {}),
      };
      const problem = entryProblem(entry);
      if (problem) throw new Error(`entry ${i + 1}: ${problem}`);
      const blind = BLINDED_REASONS.has(entry.reason) || (e as { blind?: unknown }).blind === true || input.blindAll === true;
      return blind ? { ...entry, value: blindValue(salt, entry.kind, entry.value), blinded: true as const } : entry;
    });
    const list = {
      id: input.id, version: input.version, issuedAt, expiresAt: input.expiresAt ?? issuedAt + DAYS_VALID * 86_400,
      scope: input.scope ?? ['*'], salt, entries, rules: input.rules ?? [],
    } as Omit<List, 'issuer'>;
    return JSON.stringify(signList(list, hexToBytes(key.nostrKey), generatePqKeys(hexToBytes(key.pqSeed))));
  }
  if (command === 'check' && rest.length === 3) {
    const issuers = [JSON.parse(readFileSync(rest[1], 'utf8'))].flat() as TrustedIssuer[];
    const checked = checkList(readFileSync(rest[0], 'utf8'), { id: rest[2], issuers, now: at });
    if ('problem' in checked) throw new Error(`refused (${checked.problem}): ${checked.detail}`);
    const { list } = checked;
    const blinded = list.entries.filter((e) => e.blinded).length;
    return `ok: ${list.id} version ${list.version}, ${list.entries.length} entries (${blinded} blinded), expires ${new Date(list.expiresAt * 1000).toISOString()}`;
  }
  throw new Error('usage: keygen <key-file> | sign <list.json> [--key <key-file>] | check <signed.json> <issuer.json> <list id>');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${run(process.argv.slice(2))}\n`);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
