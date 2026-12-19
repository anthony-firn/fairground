/** Device-local settings and state. Storage can be unavailable (private windows), so every call tolerates failure. */
const PREFIX = 'fairground.';
let changed: (() => void) | undefined;

/** Called after every save; the vault uses it to keep a signed-in account in sync. */
export function onChange(listener: () => void): void {
  changed = listener;
}

export function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

/** The stored text itself, unparsed: null when there is none, undefined when storage can't be read. */
export function loadText(key: string): string | null | undefined {
  try {
    return localStorage.getItem(PREFIX + key);
  } catch {
    return undefined;
  }
}

export function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
    changed?.();
  } catch {
    // Settings simply won't persist.
  }
}

/**
 * Records that this device's account was used: it showed its backup code, was saved to the vault, published something
 * or saw wallet activity. Only the Evolve account page's `/leaf/` receiver reads it (account.ts `isUsed`).
 */
export function markUsed(): void {
  if (load<string | null>('used', null) !== '1') save('used', '1');
}

/**
 * Removes everything Fairground keeps on this device but the items named in `keep`, as signing out does (vaultSync.ts
 * `signOutEverywhereLocal`). True only when it reads back that nothing else is left.
 */
export function removeAll(keep: string[] = []): boolean {
  const others = () => {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(PREFIX) && !keep.includes(key.slice(PREFIX.length))) keys.push(key);
    }
    return keys;
  };
  try {
    others().forEach((k) => localStorage.removeItem(k));
    return others().length === 0;
  } catch {
    return false;
  }
}

export function remove(key: string): void {
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    // Nothing to remove.
  }
}
