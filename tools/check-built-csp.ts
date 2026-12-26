/**
 * After the app is built: each built page carries exactly its Content-Security-Policy from app/csp.ts, once, before
 * anything it governs, and every built page has one. Fails if the build lost the plugin that puts them in
 * (app/vite.config.ts) or a page was added without a policy.
 *
 *   npm run app:build && node tools/check-built-csp.ts
 */
import { readdirSync, readFileSync } from 'node:fs';
import { builtPolicyProblem, POLICIES } from '../app/csp.ts';

const dist = new URL('../app/dist/', import.meta.url);
const built = readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.html')).map((f) => `/${f.replaceAll('\\', '/')}`);
const problems: string[] = [];

for (const page of new Set([...Object.keys(POLICIES), ...built])) {
  const problem = built.includes(page) ? builtPolicyProblem(readFileSync(new URL(`.${page}`, dist), 'utf8'), page) : 'not built';
  if (problem) problems.push(`${page}: ${problem}`);
}

if (problems.length) {
  console.error(`Built pages and app/csp.ts disagree:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(`Each built page carries its policy from app/csp.ts: ${Object.keys(POLICIES).join(', ')}`);
