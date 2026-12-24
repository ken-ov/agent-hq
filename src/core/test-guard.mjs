// No test or build run may use up the machine's memory, whatever session, script or command started it. On one deployment 3
// kernel panics in a week were jest / next build trees inside one session, holding 6.7 to 9.6 GB of 16 within 5 minutes.
// It reads the process table, not the command text (one of the runs was started from inside a script). No model is ever called.
import { spawnSync } from 'node:child_process';

/** All jest and next build trees together. One ordinary `npm test` run with 2 workers stays far below it. */
export const LIMIT_MB = 5120;
export const EVERY_MS = 10e3; // the panics grew ~35 MB/s: a 30 s tick alone can be 1 GB late

const NODE = /(^|\/)node$/;
/** Is this command a jest or next build process? Judged by the program and its script, never by words elsewhere in the line: a
 *  claude process or a shell whose arguments merely mention jest is not one. */
export function isTestProcess(command) {
  const [bin = '', ...rest] = String(command).trim().split(/\s+/);
  if (/^(jest|next-build|next-render-worker)\b/.test(bin)) return true;
  if (/(^|\/)npm$/.test(bin)) return false;
  if (!NODE.test(bin)) return false;
  const i = rest.findIndex((a) => !a.startsWith('-'));
  if (i < 0) return false;
  const script = rest[i];
  if (/(^|\/)jest(\.js)?$/.test(script) || /\/jest-worker\//.test(script)) return true;
  return /(^|\/)next$/.test(script) && rest[i + 1] === 'build';
}
const isClaude = (command) => /(^|\/)(claude(\.exe)?|disclaimer)(\s|$)/.test(String(command).split(' -')[0]);

/** `ps -axo pid=,ppid=,rss=,command=` to rows; rss in KB. */
export const parsePs = (out) => String(out).split('\n').flatMap((line) => {
  const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
  return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]), command: m[4] }] : [];
});

/** Pure: each tree hangs from its topmost jest / next build process (the parent of the workers) and holds all its descendants. */
export function testTrees(rows) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const kids = new Map();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const test = (r) => r && !isClaude(r.command) && isTestProcess(r.command);
  const under = (r) => { // does it have a test process above it?
    const seen = new Set([r.pid]);
    for (let p = byPid.get(r.ppid); p && !seen.has(p.pid); p = byPid.get(p.ppid)) { if (test(p)) return true; seen.add(p.pid); }
    return false;
  };
  return rows.filter((r) => test(r) && !under(r)).map((root) => {
    const members = [root];
    for (let i = 0; i < members.length; i++) members.push(...(kids.get(members[i].pid) ?? []).filter((k) => !isClaude(k.command) && !members.includes(k)));
    return { root, pids: members.map((m) => m.pid), mb: Math.round(members.reduce((s, m) => s + m.rss, 0) / 1024) };
  }).sort((a, b) => b.mb - a.mb);
}

/** Pure: the largest tree when all of them together pass the limit, else null. One tree per check: the next check sees the rest. */
export function overLimit(rows, limitMb = LIMIT_MB) {
  const trees = testTrees(rows);
  const total = trees.reduce((s, t) => s + t.mb, 0);
  return total > limitMb ? { tree: trees[0], total, trees: trees.length } : null;
}

const sh = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 8e6 }).stdout ?? '';
/** Which session a process belongs to: claude puts its id in every child's environment. Only that one value is ever read out. */
function owner(pid, run) {
  const session = run('/bin/ps', ['-Eww', '-o', 'command=', '-p', String(pid)]).match(/(?:^|\s)CLAUDE_CODE_SESSION_ID=([\w-]+)/)?.[1] ?? 'none';
  const cwd = run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).match(/^n(.*)$/m)?.[1] ?? 'unknown';
  return { session, cwd };
}

/** One check. A tree it already signalled and that is still there gets SIGKILL. */
export function check(log, { run = sh, kill = (pid, sig) => process.kill(pid, sig), limitMb = LIMIT_MB, signalled = new Set() } = {}) {
  const over = overLimit(parsePs(run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,command='])), limitMb);
  if (!over) { signalled.clear(); return null; }
  const { root, pids, mb } = over.tree;
  const sig = signalled.has(root.pid) ? 'SIGKILL' : 'SIGTERM';
  const who = owner(root.pid, run);
  for (const pid of pids) { try { kill(pid, sig); } catch { /* already gone */ } }
  signalled.add(root.pid);
  log(`test-guard: ${sig} to the test tree of pid ${root.pid} (${mb} MB in ${pids.length} processes; all ${over.trees} test trees ${over.total} MB, limit ${limitMb} MB) session ${who.session} cwd ${who.cwd} command: ${root.command.slice(0, 200)}. Run it again with fewer workers, one at a time`);
  return { root: root.pid, sig, pids };
}

let timer = null;
const signalled = new Set();
/** Called on every dispatcher tick: checks at once, and keeps checking every EVERY_MS while the dispatcher lives. */
export function guardTestMemory(log) {
  const once = () => { try { check(log, { signalled }); } catch (err) { log(`test-guard: check failed: ${err.message}`); } };
  once();
  timer ??= setInterval(once, EVERY_MS);
  timer.unref();
}
