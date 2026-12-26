/**
 * After the app is built: each built page carries exactly its Content-Security-Policy from app/csp.ts, once, before
 * anything it loads, and every built page has one. Fails if the build lost the plugin that puts them in
 * (app/vite.config.ts) or a page was added without a policy.
 *
 *   npm run app:build && node tools/check-built-csp.ts
 */
import { readdirSync, readFileSync } from 'node:fs';
import { POLICIES } from '../app/csp.ts';

const dist = new URL('../app/dist/', import.meta.url);
const built = readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.html')).map((f) => `/${f.replaceAll('\\', '/')}`);
const problems: string[] = [];

for (const page of new Set([...Object.keys(POLICIES), ...built])) {
  const policy = POLICIES[page];
  if (!policy) {
    problems.push(`${page}: built, but app/csp.ts has no policy for it`);
    continue;
  }
  if (!built.includes(page)) {
    problems.push(`${page}: not built`);
    continue;
  }
  const html = readFileSync(new URL(`.${page}`, dist), 'utf8');
  const metas = [...html.matchAll(/<meta\b[^>]*http-equiv=["']?content-security-policy\b[^>]*>/gi)];
  if (metas.length !== 1) {
    problems.push(`${page}: ${metas.length} Content-Security-Policy meta tags, not one`);
    continue;
  }
  if (metas[0][0].match(/\scontent="([^"]*)"/)?.[1] !== policy.join('; ')) problems.push(`${page}: its policy is not the one in app/csp.ts`);
  const first = html.search(/<(script|link|style)\b/i);
  if (first !== -1 && metas[0].index > first) problems.push(`${page}: its policy comes after something it should govern`);
}

if (problems.length) {
  console.error(`Built pages and app/csp.ts disagree:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(`Each built page carries its policy from app/csp.ts: ${Object.keys(POLICIES).join(', ')}`);
