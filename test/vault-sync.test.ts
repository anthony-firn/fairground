/**
 * The app's vault sync (`app/src/lib/vaultSync.ts`) against a relay in memory: a backup that stops says so, adding a
 * passkey checks the vault before asking for one, and backups run one at a time with the session as it is when they run.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { mock, test } from 'node:test';
import { relay, publish } from './fixtures/app-net.ts';
import { passkeys } from './fixtures/app-passkey.ts';
import { createVaultEvent, deriveCredentials, newVaultKey, openVault, parseVaultEvent, recoveryCodeBytes, sealVault } from './fixtures/app-vault.ts';

// The app module imports its relay, passkeys and core through the app's own paths; point them at the fixtures.
const FAKES: Record<string, string> = { '@core/vault.ts': 'app-vault.ts', './net.ts': 'app-net.ts', './passkey.ts': 'app-passkey.ts' };
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fake = context.parentURL?.endsWith('/app/src/lib/vaultSync.ts') ? FAKES[specifier] : undefined;
    return fake ? { url: new URL(`./fixtures/${fake}`, import.meta.url).href, shortCircuit: true } : nextResolve(specifier, context);
  },
});

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  },
});

interface VaultSync {
  createAccountVault(username: string, password: string): Promise<string | undefined>;
  requirePasskey(password: string): Promise<string>;
  scheduleSync(): void;
  syncProblem(): string | undefined;
  onSyncProblem(listener: (problem: string | undefined) => void): () => void;
}
// Imported by URL so the root typecheck doesn't follow the app's path aliases.
const sync: VaultSync = await import(new URL('../app/src/lib/vaultSync.ts', import.meta.url).href);

const PASSWORD = 'correct horse battery';
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function reset() {
  store.clear();
  relay.events.length = 0;
  relay.published.length = 0;
  relay.queries = 0;
  passkeys.made = 0;
}

/** Another device adds a second factor: the vault on relays gets a new key and new wraps. */
async function rekeyElsewhere(username: string) {
  const creds = await deriveCredentials(username, PASSWORD);
  const { dataKey, wraps } = newVaultKey(creds, [{ kind: 'recovery', secret: new Uint8Array(20) }]);
  await publish(createVaultEvent(creds, sealVault(creds, dataKey, {}, wraps), Math.floor(Date.now() / 1000) + 60));
}

test('a device whose account was re-keyed elsewhere says it stopped backing up, and publishes nothing', async () => {
  reset();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await sync.createAccountVault('ada', PASSWORD);
    const told: (string | undefined)[] = [];
    const stop = sync.onSyncProblem((problem) => told.push(problem));
    await rekeyElsewhere('ada');
    const published = relay.published.length;
    localStorage.setItem('fairground.recipe', '"For you"');
    sync.scheduleSync();
    mock.timers.tick(4000);
    await settle();
    stop();
    assert.equal(relay.published.length, published, 'nothing is published over the re-keyed vault');
    assert.match(sync.syncProblem() ?? '', /changed on another device/);
    assert.equal(told.length, 1, 'the app is told once');
  } finally {
    mock.timers.reset();
  }
  // The app shows it: a toast when it happens, and on the Account screen until a backup works again.
  assert.match(readFileSync(new URL('../app/src/App.tsx', import.meta.url), 'utf8'), /onSyncProblem\(\(problem\) => \{\s+if \(problem\) toast\(/);
  assert.match(readFileSync(new URL('../app/src/screens/You.tsx', import.meta.url), 'utf8'), /\{current\.problem && <p/);
});

test('adding a passkey checks the vault before asking for one', async () => {
  reset();
  await sync.createAccountVault('grace', PASSWORD);
  await rekeyElsewhere('grace');
  await assert.rejects(sync.requirePasskey(PASSWORD), /changed on another device/);
  assert.equal(passkeys.made, 0, 'no passkey is made for an account this device can no longer update');
});

test('backups run one at a time, with the session as it is when they run', async () => {
  reset();
  mock.timers.enable({ apis: ['setTimeout'] });
  let queriesWhilePrompting = -1;
  try {
    await sync.createAccountVault('linus', PASSWORD);
    localStorage.setItem('fairground.first', '1');
    sync.scheduleSync();
    // While the passkey prompt is open, another change is saved and its backup comes due.
    passkeys.whilePrompting = async () => {
      const before = relay.queries;
      localStorage.setItem('fairground.second', '2');
      sync.scheduleSync();
      mock.timers.tick(4000);
      await settle();
      queriesWhilePrompting = relay.queries - before;
    };
    const code = await sync.requirePasskey(PASSWORD);
    const rekeyedAt = relay.published.length;
    mock.timers.tick(4000);
    await settle();
    assert.equal(queriesWhilePrompting, 0, 'no backup runs while the passkey is being added');
    assert.equal(sync.syncProblem(), undefined, 'the change this device made itself is not reported as a problem');
    assert.ok(relay.published.length > rekeyedAt, 'the change saved during the prompt is backed up afterwards');
    const creds = await deriveCredentials('linus', PASSWORD);
    for (const ev of relay.published.slice(rekeyedAt - 1)) {
      assert.ok(!parseVaultEvent(ev, creds.locator)!.wraps.some((w) => w.kind === 'password'), 'nothing the password alone opens comes after the passkey');
    }
    const newest = parseVaultEvent(relay.events[0], creds.locator)!;
    const { contents } = openVault<Record<string, string>>(creds, newest, { kind: 'recovery', secret: recoveryCodeBytes(code) });
    assert.equal(contents['fairground.second'], '2');
  } finally {
    passkeys.whilePrompting = undefined;
    mock.timers.reset();
  }
});
