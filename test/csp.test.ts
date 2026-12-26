/**
 * The app's one Trusted Types policy (`app/src/lib/trustedTypes.ts`): it vouches for the model's worker and for no other
 * script URL, on the website and inside the iOS app, and the model (`app/src/lib/model.ts`) starts its worker with it.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const at = (url: string) => Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(url) });
at('https://www.evolvetech.dev/play/fairground/');

// A browser's Trusted Types, enough to see what the app asks of it: one policy per name, its rule run on every URL.
type Rules = { createScriptURL(url: string): string };
const policies = new Map<string, Rules>();
Object.defineProperty(globalThis, 'trustedTypes', {
  configurable: true,
  value: {
    createPolicy(name: string, rules: Rules) {
      if (policies.has(name)) throw new TypeError(`policy ${name} exists`);
      policies.set(name, rules);
      return { createScriptURL: (url: string) => ({ trusted: rules.createScriptURL(url) }) };
    },
  },
});

const WORKER = 'https://www.evolvetech.dev/play/fairground/assets/embed.worker-B1x2.js';

// model.ts takes its worker's built URL from Vite (`?worker&url`) and core from `@core`: give it WORKER and src/.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './embed.worker.ts?worker&url') return { url: `data:text/javascript,${encodeURIComponent(`export default ${JSON.stringify(WORKER)}`)}`, shortCircuit: true };
    if (specifier.startsWith('@core/')) return nextResolve(new URL(`../src/${specifier.slice(6)}`, import.meta.url).href, context);
    return nextResolve(specifier, context);
  },
});
const started: unknown[] = [];
Object.defineProperty(globalThis, 'Worker', {
  configurable: true,
  value: class {
    onmessage = null;
    constructor(url: unknown, options: object) {
      started.push({ url, ...options });
    }
    postMessage() {}
  },
});
Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: location.href } });

const { WORKER_POLICY, workerUrl } = await import('../app/src/lib/trustedTypes.ts');
// By URL, so the root type check doesn't follow it into the app's Vite and `@core` imports.
const { currentEmbedder }: { currentEmbedder(): { embed(texts: string[]): Promise<Float32Array[]> } | undefined } =
  await import(new URL('../app/src/lib/model.ts', import.meta.url).href);

const NOT_THE_APP = [
  'blob:https://www.evolvetech.dev/0b1f6c7e-1111-4222-8333-944455556666',
  'data:text/javascript,postMessage(1)',
  'javascript:alert(1)',
  'https://evil.example/w.js',
  '//evil.example/w.js',
  'http://www.evolvetech.dev/play/fairground/assets/w.js',
  'https://www.evolvetech.dev:8443/w.js',
];

test('the model worker passes the one Trusted Types policy, and no other script URL does', () => {
  assert.deepEqual(workerUrl(WORKER), { trusted: WORKER });
  assert.deepEqual(workerUrl('/src/lib/embed.worker.ts?worker_file&type=module'),
    { trusted: 'https://www.evolvetech.dev/src/lib/embed.worker.ts?worker_file&type=module' }, "the dev server's worker URL");
  workerUrl(WORKER);
  assert.deepEqual([...policies.keys()], [WORKER_POLICY], 'one policy, made once');
  assert.equal(WORKER_POLICY, 'fairground-worker');
  for (const url of NOT_THE_APP) assert.throws(() => workerUrl(url), /Not one of the app's scripts/, url);
});

test("the model starts its worker with the policy's URL, once", () => {
  const model = currentEmbedder()!;
  void model.embed(['first post']);
  void model.embed(['second post']);
  assert.deepEqual(started, [{ url: { trusted: WORKER }, type: 'module' }]);
});

test("inside the iOS app the app's origin is capacitor://localhost", () => {
  at('capacitor://localhost/');
  try {
    assert.deepEqual(workerUrl('capacitor://localhost/assets/embed.worker-B1x2.js'), { trusted: 'capacitor://localhost/assets/embed.worker-B1x2.js' });
    assert.throws(() => workerUrl('https://localhost/assets/embed.worker-B1x2.js'), /Not one of the app's scripts/);
  } finally {
    at('https://www.evolvetech.dev/play/fairground/');
  }
});

test('a browser without Trusted Types gets the same check', () => {
  const tt = Object.getOwnPropertyDescriptor(globalThis, 'trustedTypes')!;
  delete (globalThis as { trustedTypes?: unknown }).trustedTypes;
  try {
    assert.equal(workerUrl(WORKER), WORKER);
    for (const url of NOT_THE_APP) assert.throws(() => workerUrl(url), /Not one of the app's scripts/, url);
  } finally {
    Object.defineProperty(globalThis, 'trustedTypes', tt);
  }
});
