#!/usr/bin/env node
// Fail-closed scan of the files git would publish: secrets, personal emails and real-looking vendor ids.
// Exit 1 on any hit. Runs in CI and before every push (see CONTRIBUTING.md). Add a pattern when a new kind of secret appears.
// Keep this list generic: a scanner that lists your real identifiers would leak them itself.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

const PATTERNS = [
  ['Slack token', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Slack webhook', /hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/\w+/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}/],
  ['Linear key', /lin_api_[A-Za-z0-9]{20,}/],
  ['AWS access key', /\b(AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['Private key', /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ['Sentry token', /sntry[su]_[A-Za-z0-9_=]{20,}/],
  ['Google API key', /AIza[0-9A-Za-z_-]{35}/],
  ['Password assignment', /(password|passwd|secret)\s*[:=]\s*['"][^'"\s]{8,}['"]/i],
  // A real Slack member/channel id (placeholders like U00000000 or U11111111 repeat one digit).
  ['Slack id', /\b[UCWG]0[A-Z0-9]{7,10}\b/, (m) => !/^[UCWG](\d)\1+$/.test(m) && /[A-Z]/.test(m.slice(1)) && /\d/.test(m.slice(1))],
  ['Email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, (m) => !/@(example\.(com|org|net)|users\.noreply\.github\.com)$|^noreply@|^no-reply@|^notifications?@/i.test(m)],
];
const SKIP = [/^package-lock\.json$/, /\.(png|jpe?g|gif|ico|webp|svg)$/i, /^scripts\/check-leaks\.mjs$/];

const files = (() => {
  try { return execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return []; }
})();
if (!files.length) { console.error('check-leaks: no files (run it inside the git checkout)'); process.exit(1); }

const hits = [];
for (const f of files) {
  if (SKIP.some((re) => re.test(f))) continue;
  let text;
  try { if (statSync(f).size > 2e6) continue; text = readFileSync(f, 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, i) => {
    for (const [name, re, keep = () => true] of PATTERNS) {
      const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      for (const m of line.matchAll(g)) if (keep(m[0])) hits.push(`${f}:${i + 1}  ${name}: ${m[0].slice(0, 12)}…`);
    }
  });
}
if (hits.length) {
  console.error(`check-leaks: ${hits.length} possible leak(s). Remove them, or replace with a placeholder (example.com, U00000000):\n  ${hits.join('\n  ')}`);
  process.exit(1);
}
console.log(`check-leaks: ${files.length} files clean`);
