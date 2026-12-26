/**
 * The Content-Security-Policy of each built page, carried in the page itself. The iOS and Android apps get no HTTP
 * headers, so without it nothing limited what a page could run or reach there. On the website the site's header also
 * applies, and a page must satisfy both, so this can only narrow it.
 *
 * Added when the app is built (vite.config.ts), not in the source pages: the dev server's React Refresh preamble is an
 * inline script, which these policies block.
 */
/** The one Trusted Types policy the app may create (app/src/lib/trustedTypes.ts), for the model's worker. */
export const WORKER_POLICY = 'fairground-worker';

export const POLICIES: Record<string, string[]> = {
  // The app shows media from any HTTPS host and uploads to the Blossom servers the reader picks, reads the relays the
  // reader picks, and may use their own Ollama. ws: only on this machine: a release build takes ?relay= links to local
  // relays for testing (linkedRelays, src/relayhealth.ts). Its one script started from code is the model's worker, and
  // it compiles WebAssembly (src/fundPolicy.ts). Inline styles as in the site's header.
  '/index.html': [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    "worker-src 'self'",
    "connect-src 'self' https: wss: http://localhost:11434 http://127.0.0.1:11434 ws://localhost:* ws://127.0.0.1:*",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "require-trusted-types-for 'script'",
    `trusted-types ${WORKER_POLICY}`,
  ],
  // The /leaf/ page receives the account keys. It loads its own script and styles and reads wallet balances from algod
  // (DEFAULT_ALGOD, src/walletkey.ts); nothing else.
  '/leaf/index.html': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "connect-src https://mainnet-api.4160.nodely.dev",
    "base-uri 'self'",
    "form-action 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ],
};

const CHARSET = '<meta charset="utf-8">';

/** A built page (`path` from the app's root, e.g. /leaf/index.html) with its policy first after the charset. */
export function withPolicy(html: string, path: string): string {
  const policy = POLICIES[path];
  if (!policy) throw new Error(`${path} has no Content-Security-Policy in app/csp.ts`);
  if (!html.includes(CHARSET)) throw new Error(`${path} has no ${CHARSET} to put its Content-Security-Policy after`);
  const inline = html.match(/<script\b(?![^>]*\ssrc=)[^>]*>/i);
  if (inline) throw new Error(`${path} has an inline script, which its Content-Security-Policy blocks: ${inline[0]}`);
  // A <style> element falls under style-src-elem, else style-src, else default-src.
  const styles = ['style-src-elem', 'style-src', 'default-src'].map((name) => policy.find((d) => d.startsWith(`${name} `))).find(Boolean);
  const style = !styles?.split(' ').includes("'unsafe-inline'") && html.match(/<style\b[^>]*>/i);
  if (style) throw new Error(`${path} has an inline style, which its Content-Security-Policy blocks: ${style[0]}`);
  return html.replace(CHARSET, `${CHARSET}\n  <meta http-equiv="Content-Security-Policy" content="${policy.join('; ')}">`);
}

/**
 * What is wrong with a built page's policy, if anything (tools/check-built-csp.ts runs it after a build): the page must
 * carry exactly its policy from POLICIES, once, before anything the policy governs. A Report-Only policy enforces
 * nothing, so it doesn't count.
 */
export function builtPolicyProblem(html: string, path: string): string | undefined {
  const policy = POLICIES[path];
  if (!policy) return 'app/csp.ts has no policy for it';
  const metas = [...html.matchAll(/<meta\b[^>]*\bhttp-equiv=["']?content-security-policy(?=["'\s/>])[^>]*>/gi)];
  if (metas.length !== 1) return `${metas.length} Content-Security-Policy meta tags, not one`;
  if (metas[0][0].match(/\scontent="([^"]*)"/)?.[1] !== policy.join('; ')) return 'its policy is not the one in app/csp.ts';
  const first = html.search(/<(base|link|script|style)\b/i);
  if (first !== -1 && metas[0].index > first) return 'its policy comes after something it governs';
}
