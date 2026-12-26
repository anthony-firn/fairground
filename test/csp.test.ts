/**
 * The app's one Trusted Types policy (`app/src/lib/trustedTypes.ts`): it vouches for the model's built worker and for
 * no other script URL, not even one on the same origin; the model (`app/src/lib/model.ts`) starts its worker with it.
 * Then the Content-Security-Policy of each built page (`app/csp.ts`): what it lets the app and `/leaf/` reach.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { builtPolicyProblem, POLICIES, WORKER_POLICY, withPolicy } from '../app/csp.ts';
import { DEFAULT_GATEWAY, DEFAULT_RELAYS } from '../src/defaults.ts';
import { DEFAULT_INDEXER } from '../src/rails/algorand.ts';
import { ROUTER_API } from '../src/swap.ts';
import { DEFAULT_ALGOD } from '../src/walletkey.ts';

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

// trustedTypes.ts takes the worker's built URL from Vite (`?worker&url`), model.ts takes core from `@core`: give
// them WORKER and src/.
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

// By URL, so the root type check doesn't follow them into the app's Vite and `@core` imports.
const { modelWorkerUrl }: { modelWorkerUrl(): unknown } = await import(new URL('../app/src/lib/trustedTypes.ts', import.meta.url).href);
const { currentEmbedder }: { currentEmbedder(): { embed(texts: string[]): Promise<Float32Array[]> } | undefined } =
  await import(new URL('../app/src/lib/model.ts', import.meta.url).href);

const NOT_THE_WORKER = [
  'blob:https://www.evolvetech.dev/0b1f6c7e-1111-4222-8333-944455556666',
  'data:text/javascript,postMessage(1)',
  'javascript:alert(1)',
  'https://evil.example/w.js',
  '//evil.example/w.js',
  'http://www.evolvetech.dev/play/fairground/assets/embed.worker-B1x2.js',
  'https://www.evolvetech.dev:8443/play/fairground/assets/embed.worker-B1x2.js',
  // The website's origin serves other apps, and the app has other scripts: none of them is the worker.
  'https://www.evolvetech.dev/mail/assets/index-B1x2.js',
  'https://www.evolvetech.dev/play/fairground/assets/main-B1x2.js',
  '/src/lib/embed.worker.ts?worker_file&type=module',
  // The worker's own URL with anything added.
  `${WORKER}?x`,
  `${WORKER}#x`,
];

test('the one Trusted Types policy vouches for the model worker and no other script URL, even from the same origin', () => {
  assert.deepEqual(modelWorkerUrl(), { trusted: WORKER });
  modelWorkerUrl();
  assert.deepEqual([...policies.keys()], [WORKER_POLICY], 'one policy, made once');
  assert.equal(WORKER_POLICY, 'fairground-worker');
  const rule = policies.get(WORKER_POLICY)!;
  assert.equal(rule.createScriptURL('assets/embed.worker-B1x2.js'), WORKER, 'the same URL, relative to the page');
  for (const url of NOT_THE_WORKER) assert.throws(() => rule.createScriptURL(url), /Not the model's worker/, url);
});

test("the model starts its worker with the policy's URL, once", () => {
  const model = currentEmbedder()!;
  void model.embed(['first post']);
  void model.embed(['second post']);
  assert.deepEqual(started, [{ url: { trusted: WORKER }, type: 'module' }]);
});

test("a browser without Trusted Types gets the worker's plain URL", () => {
  const tt = Object.getOwnPropertyDescriptor(globalThis, 'trustedTypes')!;
  delete (globalThis as { trustedTypes?: unknown }).trustedTypes;
  try {
    assert.equal(modelWorkerUrl(), WORKER);
  } finally {
    Object.defineProperty(globalThis, 'trustedTypes', tt);
  }
});

// The built pages' Content-Security-Policy (app/csp.ts), as vite.config.ts puts it into each page.
const page = (name: string) => withPolicy(readFileSync(new URL(`../app/${name}`, import.meta.url), 'utf8'), `/${name}`);
function policyOf(html: string): Map<string, string[]> {
  const metas = [...html.matchAll(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g)];
  assert.equal(metas.length, 1, 'one policy');
  return new Map(metas[0][1].split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
}

/** Whether `directive` (or default-src) lets a page on `self` reach `url`: the scheme, host, port and 'self' sources used. */
function allows(policy: Map<string, string[]>, directive: string, url: string, self = 'https://www.evolvetech.dev'): boolean {
  const u = new URL(url);
  return (policy.get(directive) ?? policy.get('default-src') ?? []).some((source) => {
    if (source === "'self'") return `${u.protocol}//${u.host}` === self;
    if (/^[a-z][a-z0-9+.-]*:$/.test(source)) return u.protocol === source;
    const host = source.match(/^([a-z]+:)\/\/([^/:]+)(?::(\d+|\*))?$/);
    return !!host && u.protocol === host[1] && u.hostname === host[2] && (host[3] === '*' || u.port === (host[3] ?? ''));
  });
}

const app = policyOf(page('index.html'));
const leaf = policyOf(page('leaf/index.html'));

test('both built pages carry a policy before anything loads: no inline or eval script, Trusted Types required', () => {
  for (const name of ['index.html', 'leaf/index.html']) {
    const html = page(name);
    assert.ok(html.indexOf('Content-Security-Policy') < Math.min(html.indexOf('<script'), html.indexOf('<link') >>> 0), `${name}: before its scripts`);
    const policy = policyOf(html);
    for (const bad of ["'unsafe-inline'", "'unsafe-eval'", 'data:', 'blob:', 'https:', '*']) assert.ok(!policy.get('script-src')!.includes(bad), `${name}: script-src ${bad}`);
    assert.deepEqual(policy.get('require-trusted-types-for'), ["'script'"], name);
    assert.ok(policy.get('base-uri') && policy.get('form-action'), name);
    for (const headerOnly of ['frame-ancestors', 'report-uri', 'sandbox']) assert.ok(!policy.has(headerOnly), `${name}: ${headerOnly} is ignored in a <meta>`);
  }
  assert.deepEqual(app.get('trusted-types'), [WORKER_POLICY], "the app: only the worker's policy");
  assert.deepEqual(leaf.get('trusted-types'), ["'none'"], '/leaf/: no policy at all');
  assert.deepEqual(leaf.get('script-src'), ["'self'"], '/leaf/ runs no WebAssembly');
  assert.throws(() => withPolicy('<head><meta charset="utf-8"><script>1</script></head>', '/index.html'), /inline script/);
  assert.throws(() => withPolicy('<head><meta charset="utf-8"></head>', '/other.html'), /no Content-Security-Policy/);
});

test('the build refuses an inline <style> in a page whose policy blocks inline styles', () => {
  const styled = '<head><meta charset="utf-8"><style>h1 { color: red }</style></head>';
  assert.throws(() => withPolicy(styled, '/leaf/index.html'), /inline style/);
  assert.match(withPolicy(styled, '/index.html'), /<style>/, "the app page's policy allows inline styles");
});

test('the post-build check passes a built page only with exactly its policy, before anything it governs', () => {
  const source = readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  const built = page('index.html');
  assert.equal(builtPolicyProblem(built, '/index.html'), undefined);
  assert.match(builtPolicyProblem(source, '/index.html') ?? '', /0 Content-Security-Policy meta tags/, 'a build without the plugin');
  const reportOnly = source.replace('<meta charset="utf-8">',
    `<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy-Report-Only" content="${POLICIES['/index.html'].join('; ')}">`);
  assert.match(builtPolicyProblem(reportOnly, '/index.html') ?? '', /0 Content-Security-Policy meta tags/, 'Report-Only enforces nothing');
  const afterBase = built.replace('<meta http-equiv="Content-Security-Policy"', '<base href="https://evil.example/">\n  <meta http-equiv="Content-Security-Policy"');
  assert.match(builtPolicyProblem(afterBase, '/index.html') ?? '', /comes after/, 'after a <base>, which it governs');
  assert.match(builtPolicyProblem(built, '/leaf/index.html') ?? '', /not the one in app\/csp.ts/);
  assert.match(builtPolicyProblem(built, '/other.html') ?? '', /no policy/);
});

test('the app reaches what it uses, and not the local network', async () => {
  const { DEFAULT_MEDIA_SERVERS }: { DEFAULT_MEDIA_SERVERS: string[] } = await import(new URL('../app/src/lib/upload.ts', import.meta.url).href);
  const uses = [...DEFAULT_RELAYS, DEFAULT_GATEWAY, DEFAULT_ALGOD, DEFAULT_INDEXER, ROUTER_API, ...DEFAULT_MEDIA_SERVERS,
    'http://localhost:11434/api/embed', 'ws://localhost:7791', 'wss://relay.someone-picked.example'];
  for (const url of uses) assert.ok(allows(app, 'connect-src', url), url);
  for (const url of ['ws://192.168.1.20:7777', 'http://10.0.0.1/admin', 'ws://relay.example.com', 'http://localhost:8080']) assert.ok(!allows(app, 'connect-src', url), url);
  for (const url of ['https://cdn.example/a.jpg', 'data:image/svg+xml,<svg/>', 'blob:https://www.evolvetech.dev/1']) assert.ok(allows(app, 'img-src', url), url);
  for (const url of ['https://cdn.example/a.m3u8', 'blob:https://www.evolvetech.dev/1']) assert.ok(allows(app, 'media-src', url), url);
  assert.ok(allows(app, 'worker-src', 'https://www.evolvetech.dev/play/fairground/assets/embed.worker-B1x2.js'));
  assert.ok(!allows(app, 'worker-src', 'blob:https://www.evolvetech.dev/1'), 'no worker from a blob');
  assert.ok(allows(app, 'script-src', 'https://www.evolvetech.dev/play/fairground/assets/index-B1x2.js'));
  assert.ok(allows(app, 'script-src', 'capacitor://localhost/assets/index-B1x2.js', 'capacitor://localhost'), 'inside the iOS app');
});

test('/leaf/ reaches only algod', () => {
  assert.ok(allows(leaf, 'connect-src', `${DEFAULT_ALGOD}/v2/accounts/X`));
  for (const url of [...DEFAULT_RELAYS, DEFAULT_GATEWAY, DEFAULT_INDEXER, 'https://evil.example/']) assert.ok(!allows(leaf, 'connect-src', url), url);
  for (const directive of ['img-src', 'media-src', 'worker-src', 'frame-src', 'object-src']) assert.ok(!allows(leaf, directive, 'https://evil.example/x'), directive);
});
