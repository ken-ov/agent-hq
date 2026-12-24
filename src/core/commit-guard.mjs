#!/usr/bin/env node
// commit-guard: one session must not commit another session's uncommitted edits.
// Several Claude sessions share one working tree. Git only knows "this file changed", not who changed it, so `git add <file>` or
// `git commit -a` in session A also takes session B's half-done edits, under A's message (seen 2026-12-09: a scheduled
// session's commit took an interactive session's test hunks). This hook keeps who edited what, and refuses such a commit.
//   PostToolUse Edit|Write|MultiEdit|NotebookEdit: the file is this session's.
//   PreToolUse Bash: snapshot the dirty files (mtime:size); if the command commits, refuse (exit 2) when a file it would commit
//     holds edits of another live session, or when the index already holds a file this session neither edited nor names in
//     the command (another session ran `git add`; seen 2026-12-24: six such files went out under an unrelated message).
//   PostToolUse Bash: every dirty file whose snapshot changed during the command is this session's (not when the command ran
//     over BASH_WINDOW_MS, nor when another session recorded that file inside the window); a file no longer dirty is
//     dropped; after this session's own commit, the committed files are no longer its.
//   SessionEnd: the session's files are released.
// A session is live until SessionEnd or until neither its edit nor its transcript moved for STALE_MS. A session an hq engine started
// (HQ_SESSION_ID) goes by that id in every agent process under it, and its edits are free once the engine's hq.db says it ended.
// Ledger: <git dir>/commit-guard.json (never committed). `<repo>/.commit-guard-ignore` lists globs that machines write
// (state files): they are never attributed from a Bash snapshot.
// Fails open: an error never blocks a tool call. Projects that copy this file keep the copies identical (a test compares them).
// Usage as a hook: node commit-guard.mjs [<repo> ...]   (default: the repo holding this file)
// For a script that commits everything (`git add -A`): node commit-guard.mjs held <repo> [--except <session id>] prints, one per
// line, the dirty files another live session holds, so the script leaves them out (FN hq bin/sync.sh; agent-tick passes the
// routine's session id as HQ_SESSION_ID so the routine still commits its own files).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STALE_MS = 8 * 3600e3;
/** A Bash call longer than this attributes nothing: in a long window (a test run) other sessions' edits land too. */
export const BASH_WINDOW_MS = 30e3;
/** Put in front of `git commit` when the staged content is only yours (git add -p, or a blob staged with hash-object). */
export const OVERRIDE = 'HQ_COMMIT_SHARED=ok';
/** Put in front of `git commit` to also take files another session staged. Only when the user asked for that commit. */
export const OVERRIDE_ALL = 'HQ_COMMIT_SHARED=all';
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
/** The repo that holds this file. */
const HOME_REPO = (() => { let d = dirname(fileURLToPath(import.meta.url)); while (d !== dirname(d) && !existsSync(join(d, '.git'))) d = dirname(d); return d; })();

/** Shell words of a command; the operators && || ; | & and newline are tokens of their own ({op}). Quotes are removed,
 *  `$( … )` stays inside its word. Rough, but enough to find `cd`, `git add` and `git commit` and their paths. */
export function tokens(cmd) {
  const out = [];
  let w = null;
  const push = () => { if (w !== null) out.push(w); w = null; };
  for (let i = 0; i < cmd.length;) {
    const c = cmd[i];
    if (c === "'") { const j = cmd.indexOf("'", i + 1); const e = j < 0 ? cmd.length : j; w = (w ?? '') + cmd.slice(i + 1, e); i = e + 1; continue; }
    if (c === '"') {
      let j = i + 1; let s = '';
      while (j < cmd.length && cmd[j] !== '"') { if (cmd[j] === '\\' && j + 1 < cmd.length) { s += cmd[j + 1]; j += 2; } else s += cmd[j++]; }
      w = (w ?? '') + s; i = j + 1; continue;
    }
    if (c === '$' && cmd[i + 1] === '(') {
      let d = 0; let j = i + 1;
      for (; j < cmd.length; j++) { if (cmd[j] === '(') d++; else if (cmd[j] === ')' && --d === 0) break; }
      w = (w ?? '') + cmd.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === '\\' && i + 1 < cmd.length) { w = (w ?? '') + cmd[i + 1]; i += 2; continue; }
    if ((c === '&' || c === '|') && cmd[i + 1] === c) { push(); out.push({ op: c + c }); i += 2; continue; }
    if (c === ';' || c === '|' || c === '&' || c === '\n') { push(); out.push({ op: c }); i++; continue; }
    if (/\s/.test(c)) { push(); i++; continue; }
    w = (w ?? '') + c; i++;
  }
  push();
  return out;
}

const VALUE_OPTS = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--author', '--date', '-t', '--template', '--fixup', '--squash', '--cleanup', '--trailer', '--pathspec-from-file']);
const inside = (p, root) => p === root || p.startsWith(root + sep);

/**
 * Pure: what a shell command does to `repo`: { commits, all, paths, override }. `all` = it stages or commits every change
 * (`git add -A|.|-u`, `git commit -a`); `paths` = repo-relative files or folders it names to `git add` / `git commit`.
 */
export function commitPlan(cmd, cwd, repo, home = homedir()) {
  const plan = { commits: false, all: false, paths: [], override: cmd.includes(OVERRIDE) || cmd.includes(OVERRIDE_ALL), overrideAll: cmd.includes(OVERRIDE_ALL) };
  const segs = [[]];
  for (const t of tokens(cmd)) { if (typeof t === 'object') segs.push([]); else segs.at(-1).push(t); }
  const abs = (p, base) => resolve(base, p.replace(/^~(?=\/|$)/, home));
  const addPath = (p, base) => { const a = abs(p, base); if (a === repo) plan.all = true; else if (inside(a, repo)) plan.paths.push(relative(repo, a)); };
  let dir = cwd;
  for (let s of segs) {
    while (s.length && /^[A-Za-z_]\w*=/.test(s[0])) s = s.slice(1);
    if (s[0] === 'cd') { if (s[1]) dir = abs(s[1], dir); continue; }
    if (s[0] !== 'git') continue;
    let i = 1; let gdir = dir;
    while (i < s.length && s[i].startsWith('-')) {
      if (s[i] === '-C' && s[i + 1]) { gdir = abs(s[i + 1], gdir); i += 2; } else if (s[i] === '-c') i += 2; else i++;
    }
    if (!inside(gdir, repo)) continue;
    const sub = s[i]; const args = s.slice(i + 1);
    if (sub === 'add') {
      for (const a of args) {
        if (['-A', '--all', '-u', '--update'].includes(a)) plan.all = true;
        else if (!a.startsWith('-')) addPath(a, gdir);
      }
    } else if (sub === 'commit') {
      plan.commits = true;
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (a === '--') { for (const p of args.slice(k + 1)) addPath(p, gdir); break; }
        if (VALUE_OPTS.has(a)) { k++; continue; }
        if (a === '--all') { plan.all = true; continue; }
        if (/^-[A-Za-z]+$/.test(a)) { if (a.includes('a')) plan.all = true; if (/[mFCct]$/.test(a)) k++; continue; }
        if (a.startsWith('-')) continue;
        addPath(a, gdir);
      }
    }
  }
  return plan;
}

/** Pure: the files `plan` would commit: what is staged, plus every dirty file (all) or the dirty files under a named path. */
export function commitFiles(plan, dirty, staged) {
  const files = new Set(staged);
  for (const f of Object.keys(dirty)) if (plan.all || plan.paths.some((p) => f === p || f.startsWith(`${p}/`))) files.add(f);
  return [...files];
}

/** Pure: is a ledger entry's session still live at nowMs? (its transcript mtime, when known, counts as activity) */
export const live = (e, nowMs, transcriptMs = 0) => nowMs - Math.max(Date.parse(e.at) || 0, transcriptMs) < STALE_MS && !e.ended;

/** Pure: [{file, session, at}] for each file in `files` that another live session (≠ sid) has edited and not committed. */
export function blockers(ledger, files, sid, nowMs, transcriptMs = () => 0, over = () => false) {
  const hits = [];
  for (const f of files) for (const [other, e] of Object.entries(ledger[f] ?? {})) if (other !== sid && live(e, nowMs, transcriptMs(e)) && !over(other, e.at)) hits.push({ file: f, session: other, at: e.at });
  return hits;
}

export function refusal(hits) {
  const lines = hits.map((h) => `  ${h.file}: edited by session ${h.session.slice(0, 8)} at ${h.at.slice(11, 16)} UTC, not committed yet`);
  return ['commit-guard: this commit would take in another session\'s uncommitted edits:', ...lines,
    'Commit only your own changes: leave those files out, or stage only your hunks (`git add -p`, or a blob of your version with',
    '`git hash-object -w` + `git update-index --cacheinfo`), or wait for that session to commit. When what is staged is only yours,',
    `put ${OVERRIDE} in front of git commit.`].join('\n');
}

/** Pure: the staged files that are not this commit's: in the index before the command, not named by it, and never edited by
 *  this session (`ledger[f][sid]`). Files matching `ignore` (machine-written state) are left out. */
export function foreignStaged(plan, staged, ledger, sid, ignore = []) {
  const named = (f) => plan.paths.some((p) => f === p || f.startsWith(`${p}/`));
  return staged.filter((f) => !named(f) && !ledger[f]?.[sid] && !ignore.some((re) => re.test(f)));
}

export function refusalStaged(files) {
  return ['commit-guard: the index already holds files this session did not edit and this command does not name:', ...files.map((f) => `  ${f}`),
    'Another session staged them; this commit would publish them under your message. Take them out of the index',
    `(\`git restore --staged ${files.length > 3 ? '<file> …' : files.join(' ')}\`; the edits stay in the working tree), then commit again.`,
    `${OVERRIDE} does not waive this. Only when the user asked you to commit them too: ${OVERRIDE_ALL} in front of git commit.`].join('\n');
}

// ---- I/O -------------------------------------------------------------------------------------------------------------------

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 });
const sigOf = (f) => { try { const s = statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return 'gone'; } };
const mtime = (f) => { try { return f ? statSync(f).mtimeMs : 0; } catch { return 0; } };

/** repo-relative dirty file -> "mtime:size" (tracked changes and untracked files; ignored files are not listed). */
export function dirtyFiles(repo) {
  const parts = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0');
  const files = {};
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    if (e[0] === 'R' || e[0] === 'C') i++; // the next part is the source path
    files[e.slice(3)] = sigOf(join(repo, e.slice(3)));
  }
  return files;
}

const globRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*')}$`);
function ignoreOf(repo) {
  try { return readFileSync(join(repo, '.commit-guard-ignore'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map(globRe); } catch { return []; }
}

function gitDir(repo) {
  const d = join(repo, '.git');
  try { if (statSync(d).isDirectory()) return d; } catch { /* worktree or submodule */ }
  return git(repo, ['rev-parse', '--absolute-git-dir']).trim();
}
const ledgerFile = (repo) => join(gitDir(repo), 'commit-guard.json');
function readLedger(repo) { try { return JSON.parse(readFileSync(ledgerFile(repo), 'utf8')); } catch { return {}; } }
function writeLedger(repo, l) {
  const f = ledgerFile(repo); const tmp = `${f}.${process.pid}`;
  for (const k of Object.keys(l)) if (!Object.keys(l[k]).length) delete l[k];
  writeFileSync(tmp, `${JSON.stringify(l)}\n`); renameSync(tmp, f);
}
const snapFile = (repo, sid, id) => {
  const d = join(tmpdir(), 'commit-guard'); mkdirSync(d, { recursive: true });
  return join(d, `${createHash('sha1').update(repo).digest('hex').slice(0, 12)}-${sid}-${id ?? 'last'}.json`);
};

function own(l, file, sid, tp, nowIso) { (l[file] ??= {})[sid] = { at: nowIso, transcript: tp ?? null }; }

/** For a script that has just written a whole file: it is this session's alone, whatever another session's Bash snapshot says. */
export function claim(repo, file, sid) {
  const l = readLedger(repo); l[file] = {}; own(l, file, sid, null, new Date().toISOString()); writeLedger(repo, l);
}

/** (sid, at) -> does an hq.db (the engine's this file belongs to, or `repo`'s) say the session ended after its edit at `at`? No when
 *  there is no store, for an id no store knows (an interactive session), or when someone went on with the session by hand. */
function overIn(repo) {
  const stores = process.env.HQ_DB ? [process.env.HQ_DB] : [HOME_REPO, repo].flatMap((d) => [join(d, 'state/hq.db'), join(d, 'workspace/state/hq.db')]);
  return (sid, at) => {
    for (const f of stores.filter((s) => existsSync(s))) {
      try {
        const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(f, { readOnly: true }); // loaded only here: most calls need no store
        try { const row = db.prepare('SELECT status, ended_at FROM sessions WHERE id = ?').get(sid); if (row) return row.status !== 'in-process' && !(at > row.ended_at); } finally { db.close(); }
      } catch { /* no sessions in this store, or it cannot be read: the rule without a store applies */ }
    }
    return false;
  };
}

/** The hook for one repo. Returns a refusal text to block the call, else null. */
export function handle(repo, input, now = Date.now()) { // `now` is injectable for tests
  const { hook_event_name: ev, session_id: sid, tool_name: tool, tool_input: ti = {}, tool_use_id: tuid, transcript_path: tp } = input;
  if (!sid) return null;
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const nowIso = new Date(now).toISOString();
  if (ev === 'SessionEnd') {
    const l = readLedger(repo); let hit = false;
    for (const f of Object.keys(l)) if (l[f][sid]) { delete l[f][sid]; hit = true; }
    if (hit) writeLedger(repo, l);
    return null;
  }
  if (ev === 'PostToolUse' && WRITE_TOOLS.has(tool)) {
    const p = ti.file_path ?? ti.notebook_path;
    if (!p) return null;
    const a = resolve(cwd, p);
    if (!inside(a, repo)) return null;
    const l = readLedger(repo); own(l, relative(repo, a), sid, tp, nowIso); writeLedger(repo, l);
    return null;
  }
  if (tool !== 'Bash' || typeof ti.command !== 'string') return null;
  const plan = commitPlan(ti.command, cwd, repo);
  if (ev === 'PreToolUse') {
    const dirty = dirtyFiles(repo);
    let head = null; try { head = git(repo, ['rev-parse', 'HEAD']).trim(); } catch { /* no commit yet */ }
    writeFileSync(snapFile(repo, sid, tuid), JSON.stringify({ t: now, dirty, head }));
    if (!plan.commits || plan.overrideAll) return null;
    const staged = git(repo, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
    const ledger = readLedger(repo);
    const foreign = foreignStaged(plan, staged, ledger, sid, ignoreOf(repo));
    if (foreign.length) return refusalStaged(foreign);
    if (plan.override) return null;
    const files = commitFiles(plan, dirty, staged);
    const hits = blockers(ledger, files, sid, now, (e) => mtime(e.transcript), overIn(repo));
    return hits.length ? refusal(hits) : null;
  }
  if (ev === 'PostToolUse') {
    const sf = snapFile(repo, sid, tuid);
    let pre = null; try { pre = JSON.parse(readFileSync(sf, 'utf8')); unlinkSync(sf); } catch { /* no pre snapshot */ }
    const dirty = dirtyFiles(repo);
    const ign = ignoreOf(repo);
    const l = readLedger(repo);
    for (const f of Object.keys(l)) if (!(f in dirty)) delete l[f]; // committed or reverted: nobody's any more
    if (pre) {
      // A change another session recorded inside this window is its own (its Edit, or its shorter Bash), not this command's.
      const theirs = (f) => Object.entries(l[f] ?? {}).some(([o, e]) => o !== sid && Date.parse(e.at) >= (pre.t ?? 0));
      if (now - (pre.t ?? 0) <= BASH_WINDOW_MS) {
        for (const [f, s] of Object.entries(dirty)) if (pre.dirty[f] !== s && !ign.some((re) => re.test(f)) && !theirs(f)) own(l, f, sid, tp, nowIso);
      }
      if (plan.commits && pre.head) {
        let head = null; try { head = git(repo, ['rev-parse', 'HEAD']).trim(); } catch { /* */ }
        if (head && head !== pre.head) {
          for (const f of git(repo, ['diff', '--name-only', '-z', pre.head, head]).split('\0').filter(Boolean)) if (l[f]) delete l[f][sid];
        }
      }
    }
    writeLedger(repo, l);
  }
  return null;
}

/** The dirty files of `repo` that a live session other than `except` holds (for a script that commits everything). */
export function held(repo, except = null, now = Date.now()) {
  const dirty = dirtyFiles(repo); const l = readLedger(repo); const over = overIn(repo);
  return Object.keys(l).filter((f) => f in dirty && Object.entries(l[f]).some(([sid, e]) => sid !== except && live(e, now, mtime(e.transcript)) && !over(sid, e.at))).sort();
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  process.removeAllListeners('warning'); // Node 22 calls node:sqlite experimental on stderr, where the refusal goes
  if (process.argv[2] === 'held') {
    const a = process.argv.slice(3); const ex = a.indexOf('--except');
    const except = ex >= 0 ? a[ex + 1] || null : null;
    const repo = a.find((x, i) => !x.startsWith('--') && a[i - 1] !== '--except');
    try { for (const f of held(realpathSync(resolve(repo ?? '.')), except)) console.log(f); process.exit(0); } catch (e) { console.error(`commit-guard held: ${e.message}`); process.exit(1); }
  }
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const hq = process.env.HQ_SESSION_ID;
    if (hq && hq !== input.session_id) {
      if (input.hook_event_name === 'SessionEnd') process.exit(0); // an agent process under the session ended, not the session
      input.session_id = hq;
      if (input.transcript_path) input.transcript_path = join(dirname(input.transcript_path), `${hq}.jsonl`);
    }
    const repos = (process.argv.slice(2).length ? process.argv.slice(2) : [HOME_REPO]).map((r) => { try { return realpathSync(resolve(r.replace(/^~(?=\/|$)/, homedir()))); } catch { return null; } }).filter((r) => r && existsSync(join(r, '.git'))); // a folder that is no git repo is skipped
    const refusals = [];
    for (const r of repos) { try { const why = handle(r, input); if (why) refusals.push(why); } catch (e) { console.error(`commit-guard: ${r}: ${e.message} (not blocking)`); } }
    if (refusals.length) { console.error(refusals.join('\n\n')); process.exit(2); }
  } catch (e) { console.error(`commit-guard: ${e.message} (not blocking)`); }
  process.exit(0);
}
