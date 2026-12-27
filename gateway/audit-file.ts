/**
 * The blocklist audit log kept in a local file, for a gateway on a server (edge platforms have no files: there the log
 * stays in memory unless the platform's own storage is wired to `createAuditLog`'s `write`). Not part of the edge bundle.
 *
 *   createGateway({ ..., blocklist: { ..., audit: fileAuditLog('/var/lib/fairground/blocklist-audit.jsonl') } })
 *
 * The hash chain has no key: it catches damage and edits to part of the file, but whoever can write the file can
 * rebuild a chain that checks out. Keep the file writable only by the gateway, and copy the latest record id elsewhere.
 *
 * To reset the version floor (say, after a list with a wrong version was applied), stop the gateway, move the file
 * aside (keep it: it is the record), and start again; or move the gateways to a new list id.
 */
import { appendFileSync, existsSync, readFileSync, truncateSync } from 'node:fs';
import { createAuditLog, type AuditLog } from '../src/lawful.ts';

/**
 * Reads and checks the chain already in `path`, then appends each new record as a line. A last line cut short (the
 * machine stopped mid-write) is logged and cut off, and the log carries on from the last whole record; any other
 * damage throws, so the gateway won't start on it.
 */
export function fileAuditLog(path: string, log: (message: string) => void = (m) => console.warn(m)): AuditLog {
  let text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (text && !text.endsWith('\n')) {
    try {
      // A whole record whose newline didn't make it to disk is kept.
      createAuditLog({ existing: text });
      appendFileSync(path, '\n');
      text += '\n';
    } catch {
      const whole = text.lastIndexOf('\n') + 1;
      log(`audit log ${path}: the last line was cut short (${text.length - whole} characters) and is dropped; carrying on from the record before it`);
      truncateSync(path, Buffer.byteLength(text.slice(0, whole)));
      text = text.slice(0, whole);
    }
  }
  return createAuditLog({ existing: text, write: (line) => appendFileSync(path, `${line}\n`, { mode: 0o600 }) });
}
