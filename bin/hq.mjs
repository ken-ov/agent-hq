#!/usr/bin/env -S node --no-warnings
// hq: the one entry point for the owner and for every agent. Run `hq help` for the list.
import { existsSync, copyFileSync, mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync, lstatSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// node:sqlite prints an ExperimentalWarning on Node 22/23; it is expected, so keep the output clean.
process.removeAllListeners('warning');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [cmd = 'help', ...rest] = process.argv.slice(2);

// The demo lives in its own home (.demo/) so it never touches a real config or workspace.
if (cmd === 'demo') process.env.HQ_HOME ??= join(ROOT, '.demo');

const { loadConfig, loadEnv, people, HOME, CONFIG_FILE, EXAMPLE_CONFIG, validate } = await import('../src/core/config.mjs');

const HELP = `hq: a local-first control tower for AI agents

Setup
  hq init                         create hq.config.json, .env, the workspace, skills and the guard hook settings
  hq demo [--no-web]              sample team data in .demo/ and the board on http://127.0.0.1:4400
  hq doctor                       check node, config, adapters, runner, hook and web password

Run
  hq run                          the dispatcher (no model) + the web board, until Ctrl-C
  hq web                          the web board only
  hq tick                         one dispatcher tick, then exit (cron-friendly)
  hq sync [adapter...]            refresh the store now, then re-derive the inbox

Read (agents start here)
  hq brief [--role pm|ta|devops] [--agent id] [--for task]
  hq inbox [--role r] [--json]    hq show <item>    hq search <words>    hq who <name>
  hq status [--json]              sources, queue, claims, last run per agent
  hq team [--json]                per teammate: newest message or comment, its age in working hours, open tasks and blockers

Act (every write goes through a gate)
  hq reply <item> --confidence 0.9 [--dry-run] -       text on stdin; below reply.minConfidence it becomes a draft
  hq post --channel <c> [--thread t] [--key k] [--dry-run] -
  hq edit <channel>:<ts> <text> | -     correct a message you sent (the id hq post / hq reply printed); [--dry-run] last
  hq done <item> [--note ".."]    hq dismiss <item> --note ".."
  hq claim <KEY> [--what ".."] [--owner id] [--hours 4]    hq release <KEY>
  hq log --agent <id> --result done|partial|idle|failed|stopped [--summary ".."] -   (report on stdin, <= 30 lines)
  hq lesson "<what went wrong -> the check that prevents it>"
  hq redo add --to <agent> "<what>"   hq redo close R-<n>   hq redo list
  hq stop | hq resume             pause / resume every agent (workspace/STOP)

Effectiveness (a separate model judges each finished session on its outcome)
  hq judge [--max 8] [--dry]      judge finished sessions now (--dry prints the first dossier, calls nothing)
  hq answered [--dry]             a small model reads the conversations behind open and unsure asks; closes what no longer waits on you
  hq effect [--days 7] [--json]   moved share, tokens per moved session, by agent, where the waste goes, what to fix
  hq mcp-unused [--days 30] [--names]   MCP tool names every session carries on each turn that no transcript called (~45 s)
  hq evolve [--check] [--tried "<fix>"] [--json]   the self-improvement queue: reverts due, open fixes, measured changes
  hq audit census | close [--partial] | status | due   the auditor's rows for today (no model), and the gate that closes only when each has a verdict
                                  (--partial, past the time box: keeps every ruled row; the unreached rows stay ? and carry to the next census)
                                  (--check exits 0 only when there is work: the evolve agent's gate)
`;

function flags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-') out.stdin = true;
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out[k] = v;
      else if (args[i + 1] !== undefined && !args[i + 1].startsWith('--') && args[i + 1] !== '-') out[k] = args[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}
const f = flags(rest);
const stdin = async () => { const c = []; for await (const x of process.stdin) c.push(x); return Buffer.concat(c).toString('utf8'); };
const print = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2));
const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
// Who holds a claim: the agent, or `<agent>@<KEY>` in a task session (HQ_TASK), so parallel sessions of one agent never share claims.
const me = () => (process.env.HQ_AGENT && process.env.HQ_TASK ? `${process.env.HQ_AGENT}@${process.env.HQ_TASK}` : process.env.HQ_AGENT);

async function context() {
  const cfg = loadConfig();
  const env = loadEnv();
  const { loadAdapters } = await import('../src/adapters/index.mjs');
  const { ready, skipped } = loadAdapters(cfg, env, { log: (...a) => console.error(...a) });
  return { cfg, env, adapters: ready, skipped };
}

async function init({ quiet = false } = {}) {
  const made = [];
  if (!existsSync(CONFIG_FILE)) { mkdirSync(dirname(CONFIG_FILE), { recursive: true }); copyFileSync(EXAMPLE_CONFIG, CONFIG_FILE); made.push(CONFIG_FILE); }
  const envFile = join(HOME, '.env');
  if (!existsSync(envFile)) { copyFileSync(join(ROOT, '.env.example'), envFile); made.push(envFile); }
  const ws = await import('../src/core/workspace.mjs');
  ws.init();
  // Skills: playbook/skills/* linked into .claude/skills/ so any Claude Code session in this folder can use them.
  const skills = join(HOME, '.claude/skills');
  mkdirSync(skills, { recursive: true });
  for (const s of readdirSync(join(ROOT, 'playbook/skills'))) {
    const to = join(skills, s);
    if (!existsSync(to) && !isLink(to)) { symlinkSync(join(ROOT, 'playbook/skills', s), to); made.push(to); }
  }
  // The guard hook, as project settings: sessions the dispatcher starts in this folder load it.
  const settings = join(HOME, '.claude/settings.json');
  if (!existsSync(settings)) {
    // commit-guard: a session may not commit another session's uncommitted edits in a shared working tree (src/core/commit-guard.mjs).
    const cg = { type: 'command', command: `node "${join(ROOT, 'src/core/commit-guard.mjs')}" "${HOME}"` };
    writeFileSync(settings, `${JSON.stringify({ hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node "${join(ROOT, 'src/core/guard.mjs')}"` }] }, { matcher: 'Bash', hooks: [cg] }],
      PostToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [cg] }],
      SessionEnd: [{ hooks: [cg] }],
    } }, null, 2)}\n`);
    made.push(settings);
  }
  if (!quiet) print(made.length ? `created:\n  ${made.join('\n  ')}\nnext: edit hq.config.json and .env, then run \`hq doctor\`` : 'already initialised; run `hq doctor`');
}
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

async function demo() {
  mkdirSync(HOME, { recursive: true });
  if (!existsSync(CONFIG_FILE)) copyFileSync(join(ROOT, 'config/hq.config.demo.json'), CONFIG_FILE);
  await init({ quiet: true });
  const { seedDemo } = await import('../src/core/demo-seed.mjs');
  const { cfg, adapters } = await context();
  await seedDemo(cfg, adapters);
  console.log(`demo workspace ready in ${HOME}`);
  if (!f['no-web']) await web();
}

async function web() {
  const { cfg, env } = await context();
  const { createWebServer } = await import('../src/web/server.mjs');
  const port = Number(env.HQ_WEB_PORT ?? cfg.web.port ?? 4400);
  const host = env.HQ_WEB_HOST ?? '127.0.0.1';
  const server = createWebServer(cfg, env);
  server.on('error', (e) => die(e.code === 'EADDRINUSE' ? `port ${port} is in use: stop the other process, or set HQ_WEB_PORT=<free port> (or web.port in hq.config.json)` : `board: ${e.message}`));
  server.listen(port, host, () => console.log(`board: http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`));
}

async function runLoop({ once = false } = {}) {
  const { cfg, env, adapters, skipped } = await context();
  for (const s of skipped) console.error(`adapter ${s.id} skipped: ${s.reason}`);
  const { loadRunner } = await import('../src/runners/index.mjs');
  const { createDispatcher } = await import('../src/core/dispatcher.mjs');
  const stamp = () => new Date().toISOString().slice(11, 19);
  const d = createDispatcher({ cfg, adapters, runner: loadRunner(cfg, env), log: (m) => console.log(stamp(), m) });
  d.recover();
  const tick = async () => {
    try {
      const r = await d.tick();
      if (r.stopped) return;
      for (const p of r.planned) console.log(stamp(), `queued ${p.agent}: ${p.reason}`);
      for (const s of r.started) console.log(stamp(), `started ${s.agent}`);
    } catch (e) { console.error(stamp(), `tick failed: ${e.stack ?? e.message}`); }
  };
  if (once) { await tick(); await Promise.all([...d.sessions.values()].map((s) => s.session.done)); await d.judging(); return; }
  await web();
  await tick();
  setInterval(tick, (cfg.dispatcher.tickSeconds ?? 30) * 1000);
  console.log(`dispatcher: ${cfg.agents.length} agent(s), tick every ${cfg.dispatcher.tickSeconds ?? 30}s; Ctrl-C to stop`);
}

async function doctor() {
  const checks = [];
  const ok = (name, pass, hint = '') => checks.push(`${pass ? 'ok  ' : 'FAIL'}  ${name}${!pass && hint ? `\n        -> ${hint}` : ''}`);
  const warn = (name, hint) => checks.push(`warn  ${name}\n        -> ${hint}`);
  const [maj, min] = process.versions.node.split('.').map(Number);
  ok(`node ${process.versions.node}`, maj > 22 || (maj === 22 && min >= 5), 'install Node 22.5 or newer (node:sqlite)');
  ok(`config ${existsSync(CONFIG_FILE) ? CONFIG_FILE : '(none: using the example)'}`, existsSync(CONFIG_FILE), 'run `hq init`');
  let cfg;
  try { cfg = loadConfig(); ok('config is valid', validate(cfg).length === 0); } catch (e) { ok('config is valid', false, e.message); }
  if (cfg) {
    const { skipped, adapters } = await context();
    for (const a of adapters) ok(`adapter ${a.id}`, true);
    for (const s of skipped) ok(`adapter ${s.id}`, false, s.reason);
    if (!adapters.length) warn('no adapter enabled', 'enable one under "adapters" in hq.config.json (or try `hq demo`)');
    const bin = cfg.runner.type === 'claude-code' ? (cfg.runner.bin ?? 'claude') : cfg.runner.command?.[0];
    let found = false;
    try { execFileSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' }); found = true; } catch { /* not on PATH */ }
    ok(`runner ${cfg.runner.type} (${bin})`, found, `install ${bin} or change "runner" in hq.config.json`);
    const { RUNNERS } = await import('../src/runners/index.mjs');
    ok('runner type is known', Boolean(RUNNERS[cfg.runner.type]), `have: ${Object.keys(RUNNERS).join(', ')}`);
    for (const a of cfg.agents) {
      const p = resolve(ROOT, a.prompt ?? `playbook/agents/${a.id}.md`);
      ok(`agent ${a.id} prompt`, existsSync(p) || existsSync(resolve(HOME, a.prompt ?? '')), `missing ${p}`);
      if ((a.kind ?? 'builder') === 'builder' && !a.reviewedBy) warn(`agent ${a.id} has no reviewer`, 'set "reviewedBy" to a reviewer agent: nobody should grade their own work');
    }
    const settings = join(HOME, '.claude/settings.json');
    ok('guard hook registered', existsSync(settings) && readFileSync(settings, 'utf8').includes('src/core/guard.mjs'), 'run `hq init`');
    const env = loadEnv();
    if (cfg.runner.type === 'claude-code' && !env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_API_KEY) warn('no CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in .env', 'a service-run `claude -p` cannot use your terminal login: run `claude setup-token` and put the token in .env');
    if (!env.HQ_WEB_PASSWORD) warn('HQ_WEB_PASSWORD is not set', 'the board works on localhost only; set it before a Cloudflare Tunnel');
  }
  print(checks.join('\n'));
  if (checks.some((c) => c.startsWith('FAIL'))) process.exit(1);
}

const commands = {
  help: () => print(HELP),
  init: () => init(),
  demo,
  doctor,
  web,
  run: () => runLoop(),
  tick: () => runLoop({ once: true }),
  async sync() {
    const { cfg, adapters, skipped } = await context();
    const { sourceOk, sourceFailed } = await import('../src/core/board.mjs');
    const { derive } = await import('../src/core/inbox.mjs');
    const wanted = f._.length ? adapters.filter((a) => f._.includes(a.id)) : adapters;
    for (const s of skipped) console.error(`skipped ${s.id}: ${s.reason}`);
    const results = await Promise.all(wanted.map(async (a) => {
      try { const r = await a.sync(); sourceOk(a.id, r); return [a.id, r]; } catch (e) { sourceFailed(a.id, e.message); return [a.id, { error: e.message }]; }
    }));
    print({ ...Object.fromEntries(results), inbox: derive(cfg) });
  },
  async brief() { const { brief } = await import('../src/core/brief.mjs'); print(brief(loadConfig(), { role: f.role, agent: f.agent, task: f.for === 'task' })); },
  async team() {
    const { liveReport, render } = await import('../src/core/team-activity.mjs');
    const cfg = loadConfig();
    if (!Object.keys(cfg.team ?? {}).length) die('no teammates in config: add them under "team" in hq.config.json (see config/hq.config.example.json)');
    const rows = liveReport(cfg);
    print(f.json ? rows : render(rows, { silentHours: cfg.teamActivity?.silentHours }).join('\n'));
  },
  async inbox() {
    const { openItems } = await import('../src/core/inbox.mjs');
    const items = openItems({ role: f.role });
    if (f.json) return print(items);
    print(items.map((i) => `#${i.id} [${i.role}/${i.kind}] ${i.who ?? ''}: ${String(i.summary).replace(/\s+/g, ' ').slice(0, 140)}`).join('\n') || 'inbox empty');
  },
  async show() {
    const { item } = await import('../src/core/inbox.mjs');
    const { all } = await import('../src/core/store.mjs');
    const it = item(f._[0] ?? die('usage: hq show <item>'));
    const thread = it.thread ? all('SELECT author_name, author, text, at FROM messages WHERE source = ? AND thread = ? ORDER BY at', it.source, it.thread) : [];
    print({ ...it, thread });
  },
  async search() {
    const { all } = await import('../src/core/store.mjs');
    const q = f._.join(' ').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
    if (!q) die('usage: hq search <words>');
    print(all('SELECT ref, source, snippet(search, 2, \'[\', \']\', \'…\', 12) AS hit FROM search WHERE search MATCH ? LIMIT 20', q.split(/\s+/).map((w) => `"${w}"`).join(' ')));
  },
  who() {
    const name = (f._[0] ?? '').toLowerCase();
    const all = people();
    const hit = Object.entries(all).filter(([k, p]) => k === name || p.name?.toLowerCase().includes(name));
    if (!hit.length) die(`nobody called "${name}" in hq.config.json`);
    print(Object.fromEntries(hit.map(([k, p]) => [k, { ...p, tags: Object.fromEntries(Object.entries(p.ids ?? {}).map(([s, id]) => [s, s === 'slack' || s === 'demo' ? `<@${id}>` : id])) }])));
  },
  async reply() {
    const { cfg, adapters } = await context();
    const { reply } = await import('../src/core/gates.mjs');
    if (!f.stdin) die('usage: echo "text" | hq reply <item> --confidence 0.9 -');
    print(await reply(cfg, adapters, f._[0], await stdin(), { confidence: f.confidence === undefined ? undefined : Number(f.confidence), dryRun: Boolean(f['dry-run']) }));
  },
  async post() {
    const { cfg, adapters } = await context();
    const { post } = await import('../src/core/gates.mjs');
    if (!f.channel || !f.stdin) die('usage: echo "text" | hq post --channel <c> [--thread t] [--key k] -');
    print(await post(cfg, adapters, { channel: f.channel, thread: f.thread, key: f.key, source: f.source, train: f.train, text: await stdin(), dryRun: Boolean(f['dry-run']) }));
  },
  async edit() {
    const { cfg, adapters } = await context();
    const { edit } = await import('../src/core/gates.mjs');
    const [id, ...words] = f._;
    if (!id || (!f.stdin && !words.length)) die('usage: hq edit <channel>:<ts> "<text>"   (or: echo "text" | hq edit <channel>:<ts> -)');
    print(await edit(cfg, adapters, id, f.stdin ? await stdin() : words.join(' '), { dryRun: Boolean(f['dry-run']) }));
  },
  async done() { const { setStatus } = await import('../src/core/inbox.mjs'); print(setStatus(f._[0], 'done', { note: f.note, dropDraft: Boolean(f['drop-draft']) })); },
  async dismiss() {
    if (!f.note) die('hq dismiss needs --note "<why>"');
    const { setStatus } = await import('../src/core/inbox.mjs'); print(setStatus(f._[0], 'dismissed', { note: f.note, dropDraft: Boolean(f['drop-draft']) }));
  },
  async claim() {
    const { claim } = await import('../src/core/board.mjs');
    // A task of a planned or canceled project is not worked (src/core/backlog.mjs offProject): the claim is refused.
    const { get } = await import('../src/core/store.mjs'); const { offProject } = await import('../src/core/backlog.mjs');
    let off = null; try { const row = get('SELECT plan FROM issues WHERE key = ?', f._[0] ?? ''); off = row?.plan ? offProject(JSON.parse(row.plan)) : null; } catch { /* no store yet: nothing known to be off */ }
    if (off) { print(`NOT WORKED: ${off} in the tracker. Skip ${f._[0]} and pick other work; it comes back once the project is started.`); process.exit(1); }
    const r = claim(f._[0] ?? die('usage: hq claim <KEY>'), f.owner ?? me() ?? 'owner', { what: f.what, hours: Number(f.hours ?? 4) });
    print(r.ok ? `claimed ${f._[0]}` : `HELD by ${r.holder} until ${r.until} (${r.what}): do not work it in parallel`);
    if (!r.ok) process.exit(1);
  },
  async release() { const { release } = await import('../src/core/board.mjs'); print(release(f._[0], f.owner ?? me() ?? null) ? `released ${f._[0]}` : 'no claim held'); },
  async status() {
    const { status } = await import('../src/core/board.mjs');
    const s = status(loadConfig());
    if (f.json) return print(s);
    const lines = ['Sources:', ...s.sources.map((x) => `  ${x.id.padEnd(10)} ${x.fails ? `FAILING x${x.fails}: ${x.last_error}` : `ok ${x.last_ok?.slice(0, 16) ?? ''}`}`),
      'Queue:', ...(s.jobs.length ? s.jobs.map((j) => `  ${j.agent.padEnd(12)} ${j.status.padEnd(8)} ${j.reason}`) : ['  (empty)']),
      'Claims:', ...(s.claims.length ? s.claims.map((c) => `  ${c.key.padEnd(12)} ${c.owner} until ${c.until.slice(11, 16)}`) : ['  (none)']),
      'Agents:', ...s.agents.map((a) => `  ${a.id.padEnd(12)} ${a.kind.padEnd(9)} last: ${a.last ? `${a.last.result} ${a.last.ended.slice(0, 16)}` : 'never'}`)];
    const { attention } = await import('../src/core/health.mjs');
    const att = attention(loadConfig());
    if (att.length) lines.unshift('Needs attention:', ...att.map((a) => `  ${a.kind.toUpperCase().padEnd(9)} ${a.text}`));
    print(lines.join('\n'));
  },
  async log() {
    const { logRun } = await import('../src/core/workspace.mjs');
    const agent = f.agent ?? process.env.HQ_AGENT ?? die('hq log needs --agent');
    // The auditor's run is done only when its audit closed: every census row has a verdict (src/core/audit.mjs).
    if (agent === 'auditor' && f.result === 'done' && !(await import('../src/core/audit.mjs')).stateOf().closed) die('hq log: the audit is not closed. `hq audit close` lists the rows with no verdict; rule on them, or log --result partial and name the rows you could not judge');
    // Started = finished: a task session does not end with its task started, no PR and no blocker, unless it hands over with `resume:`.
    if (process.env.HQ_TASK) { const { tasks, unfinished } = await import('../src/core/workspace.mjs'); const t = tasks().find((x) => x.key === process.env.HQ_TASK);
      if (unfinished(t) && (f.result === 'done' || t.resume.length < 20)) die(`${t.key} is started and not finished: its task file names no PR and no blocker. Keep working it to its PR. It cannot move -> \`stuck:\`. No room left in this run -> push the branch, write \`resume: <checkout, branch, what works, next step>\` and log --result partial.`); }
    print(logRun({ agent, task: process.env.HQ_TASK || null, result: f.result ?? die('hq log needs --result'), summary: f.summary ?? '', body: f.stdin ? await stdin() : '' }));
  },
  async lesson() { const { lesson } = await import('../src/core/workspace.mjs'); lesson(f._.join(' ') || die('usage: hq lesson "<text>"'), process.env.HQ_AGENT ?? 'owner'); print('lesson recorded'); },
  async redo() {
    const ws = await import('../src/core/workspace.mjs');
    if (f._[0] === 'close') { ws.redoClose(f._[1] ?? die('usage: hq redo close R-<n>')); return print(`closed ${f._[1]}`); }
    if (f._[0] === 'add') return print(ws.redoAdd(f.to ?? die('hq redo add needs --to <agent>'), f._.slice(1).join(' ') || die('what should be redone?')));
    print(ws.redoItems());
  },
  async judge() {
    const { cfg, env } = await context();
    const { loadRunner } = await import('../src/runners/index.mjs');
    const { judgePending } = await import('../src/core/judge.mjs');
    const r = await judgePending(cfg, loadRunner(cfg, env), { max: f.max ? Number(f.max) : undefined, dry: Boolean(f.dry), log: print });
    if (f.dry) print(r.judged[0]?.dossier ?? r.skipped ?? 'nothing to judge');
    else print(r.skipped ? `judge skipped: ${r.skipped}` : r.judged.length ? `${r.judged.length} session(s) judged` : 'nothing to judge');
  },
  async answered() {
    const { cfg, env } = await context();
    const { loadRunner } = await import('../src/runners/index.mjs');
    const { judgeAnswered } = await import('../src/core/answered.mjs');
    const r = await judgeAnswered(cfg, loadRunner(cfg, env), { dry: Boolean(f.dry) });
    print(r.skipped ? `answered judge skipped: ${r.skipped}` : r.read.map((o) => `${o.action.padEnd(6)} ${o.ref}  ${o.why}${f.dry && o.text ? `\n${o.text}\n` : ''}`).join('\n') || 'no open conversation to read');
  },
  async 'mcp-unused'() {
    const { mcpUnused, unusedText } = await import('../src/core/mcp-usage.mjs');
    print(unusedText(await mcpUnused({ days: Number(f.days ?? 30) }), Boolean(f.names)));
  },
  async effect() {
    const { effect, effectText } = await import('../src/core/effect.mjs');
    const e = effect(loadConfig(), { days: Number(f.days ?? 7) });
    print(f.json ? JSON.stringify(e) : effectText(e));
  },
  async audit() {
    const au = await import('../src/core/audit.mjs');
    const sub = f._[0];
    if (sub === 'due') process.exit(au.due() ? 0 : 1);
    // A dispatched session's time box (src/core/audit.mjs sessionBox): past it the session stops ruling and keeps what it ruled.
    const boxLine = (b) => `TIME BOX: ${b.over ? `OVER (${b.why})` : `${b.left} min left, until ${b.deadline.slice(11, 16)}Z`}: past it stop ruling, run \`hq audit close --partial\` and log --result partial (unreached rows stay ?, never ok, and carry to the next census)`;
    if (sub === 'census') {
      const { attention } = await import('../src/core/health.mjs');
      const cfg = loadConfig();
      const box = au.sessionBox(cfg);
      const r = au.start(cfg, { findings: attention(cfg), box });
      const carried = r.rows.filter((x) => x.carried);
      return print([`AUDIT ${r.day}: ${r.rows.length} row(s)${carried.length ? ` (${carried.length} carried from ${carried[0].carried}, first)` : ''}, sheet ${r.sheet}`,
        ...(box ? [boxLine(box)] : []), ...r.rows.map((x) => `${x.id} — ${x.facts}`)].join('\n'));
    }
    if (sub === 'close' && f.partial) {
      const r = au.closePartial();
      if (!r.kept) die([`audit: ${r.bad.length} ruled row(s) would not pass close; fix them, the partial close keeps only valid rulings:`, ...r.bad.map((l) => `  ${l.id}: ${l.why}`)].join('\n'));
      return print(`audit ${r.day} partial: ${r.ruled} of ${r.rows} row(s) ruled and kept; ${r.unreached.length} unreached row(s) stay ? and carry to the next census: ${r.unreached.join(', ') || 'none'}`);
    }
    if (sub === 'close') {
      const r = au.close();
      if (!r.closed) die([`audit: ${r.left.length} row(s) keep the audit open:`, ...r.left.map((l) => `  ${l.id}: ${l.why}`)].join('\n'));
      return print(`audit closed: ${r.counts.rows} row(s), ${r.counts.ok} ok, ${r.counts.miss} miss, ${r.counts.stale} stale`);
    }
    if (sub === 'status') {
      const st = au.stateOf(); const box = st.closed ? null : au.sessionBox(loadConfig());
      return print([st.closed ? `closed ${st.closed}` : st.rows.length ? 'open' : 'none', ...(box ? [boxLine(box)] : [])].join('\n'));
    }
    die('usage: hq audit census | close [--partial] | status | due');
  },
  async evolve() {
    const ev = await import('../src/core/evolve.mjs');
    if (typeof f.tried === 'string') { ev.markTried(f.tried); return print('recorded: that fix was tried'); }
    const st = ev.evolveState(loadConfig());
    if (f.check) process.exit(st.reverts.length || st.fixes.length ? 0 : 1);
    print(f.json ? JSON.stringify(st) : ev.evolveText(st));
  },
  async stop() { const ws = await import('../src/core/workspace.mjs'); ws.init(); writeFileSync(ws.ws('STOP'), `${new Date().toISOString()}\n`); print('STOP on: no agent starts, no message is sent'); },
  async resume() { const ws = await import('../src/core/workspace.mjs'); const { rmSync } = await import('node:fs'); rmSync(ws.ws('STOP'), { force: true }); const { kv } = await import('../src/core/store.mjs'); kv('auth:until', null); print('resumed'); },
};

const fn = commands[cmd];
if (!fn) die(`unknown command "${cmd}"\n\n${HELP}`);
try { await fn(); } catch (e) { die(e.code === 'stopped' ? e.message : `hq ${cmd}: ${e.message}`, e.code === 'stopped' ? 3 : 1); }
