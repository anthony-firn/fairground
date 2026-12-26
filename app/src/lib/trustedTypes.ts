/**
 * The app's one Trusted Types policy, for a Content-Security-Policy that allows only this name
 * (`trusted-types fairground-worker`, app/csp.ts), so nothing else can turn a string into a script URL. It vouches for
 * one URL, the model's built worker (model.ts starts it), and not for the rest of the app's origin: on the website that
 * origin also serves other apps.
 */
import { WORKER_POLICY } from '../../csp.ts';
// The built worker's URL (Vite bundles it as it would for `new Worker(new URL(...))`).
import embedWorker from './embed.worker.ts?worker&url';

/** The model's worker as an absolute URL; anything else throws, even another script of the app or of its origin. */
function theWorker(url: string): string {
  const worker = new URL(embedWorker, location.href).href;
  if (new URL(url, location.href).href !== worker) throw new TypeError(`Not the model's worker: ${url}`);
  return worker;
}

// TypeScript's DOM library has no Trusted Types yet; a TrustedScriptURL is typed here as the string it stands for.
type Policy = { createScriptURL(url: string): string };
let policy: Policy | undefined;

/**
 * The model worker's URL for `new Worker()`: a TrustedScriptURL from the policy where the browser has Trusted Types (it
 * requires one), the plain URL where it doesn't.
 */
export function modelWorkerUrl(): string {
  const tt = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: Policy): Policy } }).trustedTypes;
  if (!tt) return theWorker(embedWorker);
  policy ??= tt.createPolicy(WORKER_POLICY, { createScriptURL: theWorker });
  return policy.createScriptURL(embedWorker);
}
