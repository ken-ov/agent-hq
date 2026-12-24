#!/usr/bin/env node
// Fail-closed scan for secrets, personal emails and real-looking vendor ids. Exit 1 on any hit, and when it cannot read what it must scan.
//   check-leaks.mjs                    the files of the checkout that git would publish (by hand and in CI)
//   check-leaks.mjs --push <remote>    what a push sends, from git's ref lines on stdin (.githooks/pre-push)
// Add a pattern when a new kind of secret appears.
// Keep this list generic: a scanner that lists your real identifiers would leak them itself.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { text as readAll } from 'node:stream/consumers';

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
  // example.com, .org, .net and their subdomains are reserved: no real person has an address there.
  ['Email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, (m) => !/@(([a-z0-9-]+\.)*example\.(com|org|net)|users\.noreply\.github\.com)$|^noreply@|^no-reply@|^notifications?@/i.test(m)],
].map(([name, re, keep = () => true]) => [name, new RegExp(re.source, `${re.flags}g`), keep]);
const SKIP = [/^package-lock\.json$/, /\.(png|jpe?g|gif|ico|webp|svg)$/i, /^scripts\/check-leaks\.mjs$/];
const MAX_BYTES = 2e6;

const git = (args, input = '') => execFileSync('git', args, { input, maxBuffer: 2 ** 30, stdio: ['pipe', 'pipe', 'inherit'] });
const skipped = (path) => SKIP.some((re) => re.test(path));

/** [where, text] of every file in the checkout, tracked or new. */
function checkout() {
  const files = git(['ls-files', '-coz', '--exclude-standard']).toString().split('\0').filter(Boolean); // -z: a name like café.md comes as it is
  if (!files.length) throw new Error('no files (run it inside the git checkout)');
  return files.filter((f) => !skipped(f)).flatMap((f) => {
    try { return statSync(f).size > MAX_BYTES ? [] : [[f, readFileSync(f, 'utf8')]]; } catch { return []; } // deleted, not yet committed
  });
}

/**
 * [where, text] of every file version and every commit or tag message the remote does not have. Read from the commits, not from the disk:
 * a leak that a later commit removed is published all the same. An author line is not scanned, that address is its owner's to publish.
 */
async function pushed(remote) {
  const refs = (await readAll(process.stdin)).split('\n').filter(Boolean); // <local ref> <local sha> <remote ref> <remote sha>
  const tips = refs.map((line) => line.split(' ').at(-3)).filter((sha) => !/^0+$/.test(sha)); // zeros: the ref is deleted
  if (!tips.length) return [];
  const objects = git(['rev-list', '--objects', '--in-commit-order', '--reverse', `--filter=blob:limit=${MAX_BYTES + 1}`, ...tips, '--not', `--remotes=${remote}`]);
  const data = git(['cat-file', '--batch=%(objecttype) %(objectsize) %(objectname) %(rest)'], objects);
  const found = []; let commit = '';
  for (let at = 0; at < data.length;) {
    const start = data.indexOf('\n', at) + 1;
    const [, type, size, sha, path] = /^(commit|tag|tree|blob) (\d+) (\w+) (.*)\n$/s.exec(data.toString('utf8', at, start)) ?? [];
    if (!type) throw new Error(`cannot read what is pushed: ${data.toString('utf8', at, start)}`);
    const end = start + Number(size); at = end + 1;
    if (type === 'commit') commit = sha.slice(0, 7);
    if (type === 'tree' || (type === 'blob' && skipped(path))) continue;
    const text = data.toString('utf8', start, end);
    found.push(type === 'blob' ? [`${commit}:${path}`, text] : [`${sha.slice(0, 7)} message`, text.slice(text.indexOf('\n\n') + 2)]);
  }
  return found;
}

const scan = ([where, text]) => text.split('\n').flatMap((line, i) => PATTERNS.flatMap(([name, re, keep]) =>
  [...line.matchAll(re)].filter(([m]) => keep(m)).map(([m]) => `${where}:${i + 1}  ${name}: ${m.slice(0, 12)}…`)));

const push = process.argv[2] === '--push';
try {
  const found = push ? await pushed(process.argv[3]) : checkout();
  const hits = found.flatMap(scan);
  if (hits.length) throw new Error(`${hits.length} possible leak(s). Remove them, or replace with a placeholder (example.com, U00000000):\n  ${hits.join('\n  ')}`);
  console.log(`check-leaks: ${found.length} ${push ? 'pushed files and messages' : 'files'} clean`);
} catch (e) { console.error(`check-leaks: ${e.message}`); process.exit(1); }
