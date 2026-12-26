/**
 * The app's one Trusted Types policy, for a Content-Security-Policy that allows only this name
 * (`trusted-types fairground-worker`), so nothing else can turn a string into a script URL. The one script the app
 * starts from code is the model's worker (model.ts).
 */
export const WORKER_POLICY = 'fairground-worker';

/** A URL from the app's own origin, as an absolute URL; anything else throws (a blob:, data: or another host). */
function ownScript(url: string): string {
  const u = new URL(url, location.href);
  if (u.protocol !== location.protocol || u.host !== location.host) throw new TypeError(`Not one of the app's scripts: ${url}`);
  return u.href;
}

// TypeScript's DOM library has no Trusted Types yet; a TrustedScriptURL is typed here as the string it stands for.
type Policy = { createScriptURL(url: string): string };
let policy: Policy | undefined;

/**
 * `url` for `new Worker()`: a TrustedScriptURL from the policy where the browser has Trusted Types (it requires one),
 * the checked URL where it doesn't. Throws for a URL from anywhere but the app.
 */
export function workerUrl(url: string): string {
  const tt = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: Policy): Policy } }).trustedTypes;
  if (!tt) return ownScript(url);
  policy ??= tt.createPolicy(WORKER_POLICY, { createScriptURL: ownScript });
  return policy.createScriptURL(url);
}
