/**
 * The blocklist audit log kept in a local file, for a gateway on a server (edge platforms have no files: there the log
 * stays in memory unless the platform's own storage is wired to `createAuditLog`'s `write`). Not part of the edge bundle.
 *
 *   createGateway({ ..., blocklist: { ..., audit: fileAuditLog('/var/lib/fairground/blocklist-audit.jsonl') } })
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createAuditLog, type AuditLog } from '../src/lawful.ts';

/** Reads and checks the chain already in `path` (throwing if it is broken), then appends each new record as a line. */
export function fileAuditLog(path: string): AuditLog {
  return createAuditLog({
    existing: existsSync(path) ? readFileSync(path, 'utf8') : '',
    write: (line) => appendFileSync(path, `${line}\n`, { mode: 0o600 }),
  });
}
