import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, HOME } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { createDispatcher, reasonFor, inHours, composePrompt, dueTodo, taskJob, todoKeys, overStuck, closeLine } from '../src/core/dispatcher.mjs';
import { get, all, kv, run } from '../src/core/store.mjs';
import { init, logRun, redoAdd } from '../src/core/workspace.mjs';
import { claim, claims } from '../src/core/board.mjs';

const base = loadConfig();
mkdirSync(join(HOME, 'playbook/agents'), { recursive: true });
for (const id of ['triage', 'supervisor', 'nightly', 'slotted']) writeFileSync(join(HOME, `playbook/agents/${id}.md`), `# ${id}\nprocedure`);

/** A runner whose sessions end when the test says so. */
function fakeRunner(output = 'ok', code = 0) {
  const started = [];
  return {
    started,
    limitReset: (out) => (/usage limit/.test(out) ? new Date(Date.now() + 36e5) : null),
    start({ agent, prompt, env }) {
      let end;
      const done = new Promise((r) => { end = r; });
      started.push({ agent: agent.id, prompt, env, end: () => end({ code, output }) });
      return { pid: 1, done, kill: () => end({ code: 143, output: 'killed' }) };
    },
  };
}

test('inHours handles plain and overnight windows', () => {
  const at = (h) => new Date(2026, 0, 1, h);
  assert.ok(inHours('8-20', at(9)) && !inHours('8-20', at(21)));
  assert.ok(inHours('22-6', at(23)) && inHours('22-6', at(3)) && !inHours('22-6', at(12)));
  assert.ok(inHours(undefined, at(3)));
});

test('no inbox item, no slot, no cadence: no reason to run (no model is opened)', () => {
  init();
  assert.equal(reasonFor(base, base.agents[0]), null);
});

test('a new inbox item for the agent\'s role starts one session, with the prompt and HQ_AGENT', async () => {
  sinkFor('demo').message({ id: 'x1', channel: '#team', author: 'u-alice', text: '<@u-owner> help', mentions: ['u-owner'], at: minutesAgo(2) });
  const runner = fakeRunner();
  const d = createDispatcher({ cfg: base, runner });
  const r = await d.tick();
  assert.deepEqual(r.started.map((s) => s.agent), ['triage']);
  assert.equal(runner.started[0].env.HQ_AGENT, 'triage');
  assert.match(runner.started[0].prompt, /Why now: 1 new inbox item/);
  assert.match(runner.started[0].prompt, /help/);
  // Same items, next tick: nothing new to plan while the job runs.
  assert.deepEqual((await d.tick()).planned, []);
  runner.started[0].end();
  await new Promise((r) => setImmediate(r));
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'triage'").status, 'done');
  // The session did not call hq log: the dispatcher recorded the run itself.
  assert.match(get("SELECT summary FROM runs WHERE agent = 'triage'").summary, /without hq log/);
});

test('a reviewer gathers its builders\' runs: one fresh run waits, then runs after the hold or at the batch size', () => {
  logRun({ agent: 'triage', result: 'done', summary: 'x' });
  assert.equal(reasonFor(base, base.agents[1]), null);
  assert.match(reasonFor(base, base.agents[1], new Date(Date.now() + 181 * 60e3)), /run\(s\) to review/);
  assert.match(reasonFor(base, { ...base.agents[1], reviewBatch: 1 }), /1 run\(s\) to review/);
});

test('cadence + gate: a failing gate records an idle job and starts nothing', () => {
  const cfg = { ...base, agents: [{ id: 'nightly', every: 60, gate: 'exit 1' }] };
  const d = createDispatcher({ cfg, runner: fakeRunner() });
  assert.deepEqual(d.plan(), []);
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'nightly'").status, 'idle');
});

test('slots fire once per day', () => {
  const cfg = { ...base, agents: [{ id: 'slotted', at: ['00:00'] }] };
  const d = createDispatcher({ cfg, runner: fakeRunner() });
  assert.equal(d.plan().length, 1);
  all("UPDATE jobs SET status = 'done' WHERE agent = 'slotted'");
  assert.equal(d.plan().length, 0);
});

test('a usage limit requeues the job and stops all starts until the reset', async () => {
  const cfg = { ...base, agents: [{ id: 'nightly', every: 1 }, { id: 'slotted' }] };
  const runner = fakeRunner('Claude usage limit reached', 1);
  const d = createDispatcher({ cfg, runner });
  kv('limit:until', null);
  all("DELETE FROM jobs");
  d.plan();
  d.start();
  runner.started.at(-1).end();
  await new Promise((r) => setImmediate(r));
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'nightly'").status, 'queued');
  assert.ok(Date.parse(kv('limit:until')) > Date.now());
  // The hold itself, not the requeued job's own not_before: a job of another agent that is due now does not start either.
  all("INSERT INTO jobs (agent, reason, status, created, not_before) VALUES ('slotted', 'slot 00:00', 'queued', '2020-01-01', '2020-01-01')");
  assert.equal(get("SELECT count(*) AS n FROM jobs WHERE status = 'queued' AND not_before <= ?", new Date().toISOString()).n, 1);
  assert.deepEqual(d.start(), []);
  kv('limit:until', null);
  assert.deepEqual(d.start().map((x) => x.agent), ['slotted']);
});

test('the prompt carries the core rules, the procedure and the brief', () => {
  const p = composePrompt(base, base.agents[0], 'test');
  assert.match(p, /# triage/);
  assert.match(p, /## Brief/);
  assert.match(p, /Do not read them again with tool calls/);
});

test('the prompt carries the new inbox items for the agent with their thread, so the session does not open them itself', async () => {
  const { run: sql } = await import('../src/core/store.mjs');
  sql(`INSERT OR REPLACE INTO items (ref, id, role, kind, source, who, summary, thread, status, at, updated) VALUES ('t:pf', 901, 'pm', 'ask', 'chat', 'Ana', 'Can we move the release?', 'th-pf', 'open', '2999-01-01', '2999-01-01')`);
  sql(`INSERT INTO messages (source, id, thread, author_name, text, at) VALUES ('chat', 'm-pf', 'th-pf', 'Ana', 'Friday is too late for the client', '2999-01-01')`);
  const p = composePrompt(base, { ...base.agents[0], id: 'pf-agent', prompt: base.agents[0].prompt ?? `playbook/agents/${base.agents[0].id}.md`, roles: ['pm'] }, 'test');
  assert.match(p, /## Items this run is for[\s\S]*#901[\s\S]*Friday is too late for the client/);
  sql("DELETE FROM items WHERE ref = 't:pf'"); sql("DELETE FROM messages WHERE thread = 'th-pf'");
});

test('a refused credential holds every start and keeps the job; the trace and tokens are stored on a finished job', async () => {
  const { run: sql } = await import('../src/core/store.mjs');
  sql('DELETE FROM jobs'); kv('limit:until', null); kv('auth:until', null);
  const cfg = { ...base, agents: [{ id: 'nightly', kind: 'builder', every: 1 }] };
  const bad = fakeRunner('Not logged in · Please run /login', 1);
  const d = createDispatcher({ cfg, runner: bad, cwd: HOME });
  d.plan(); d.start();
  bad.started[0].end();
  await new Promise((r) => setImmediate(r));
  assert.ok(Date.parse(kv('auth:until')) > Date.now());
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'nightly'").status, 'queued');
  assert.deepEqual(d.start(), []);

  kv('auth:until', null);
  const trace = { tools: { Bash: 1 }, work: [], files: [], last: 'did it', tokens: { weighted: 1234 } };
  const good = { ...fakeRunner(), start({ agent }) { return { pid: 2, done: Promise.resolve({ code: 0, output: '{"type":"result"}', trace }), kill() {} }; } };
  const d2 = createDispatcher({ cfg, runner: good, cwd: HOME });
  d2.start();
  await new Promise((r) => setImmediate(r));
  const job = get("SELECT * FROM jobs WHERE agent = 'nightly' ORDER BY id DESC");
  assert.equal(job.status, 'done'); assert.equal(job.tokens, 1234); assert.equal(JSON.parse(job.trace).last, 'did it');
  assert.equal(kv('auth:error'), null);
  // No `hq log` from the agent: the dispatcher's report uses the trace's last words, not raw stream JSON.
  assert.match(readFileSync(get("SELECT file FROM runs WHERE agent = 'nightly' ORDER BY ended DESC").file, 'utf8'), /did it/);
});

test('a runner session gets the Bash output cap unless the config or the caller sets one', async () => {
  const { loadRunner, BASH_MAX_OUTPUT } = await import('../src/runners/index.mjs');
  const seen = [];
  const { RUNNERS } = await import('../src/runners/index.mjs');
  RUNNERS.capture = { create: () => ({ start: (o) => { seen.push(o.env); return {}; } }) };
  loadRunner({ runner: { type: 'capture' } }, {}).start({ env: {} });
  loadRunner({ runner: { type: 'capture', bashMaxOutput: 5000 } }, {}).start({ env: {} });
  assert.equal(seen[0].BASH_MAX_OUTPUT_LENGTH, String(BASH_MAX_OUTPUT));
  assert.equal(seen[1].BASH_MAX_OUTPUT_LENGTH, '5000');
  delete RUNNERS.capture;
});

test('the cadence clock counts from the last cadence job: other jobs do not push it back', () => {
  const cfg = { ...base, agents: [{ id: 'nightly', every: 60 }] };
  all("DELETE FROM jobs WHERE agent = 'nightly'");
  const t = (min) => new Date(Date.now() - min * 60e3).toISOString();
  all(`INSERT INTO jobs (agent, reason, status, created, ended) VALUES ('nightly', 'cadence every 60 min', 'done', '${t(90)}', '${t(80)}')`);
  all(`INSERT INTO jobs (agent, reason, status, created, ended) VALUES ('nightly', 'redo r1', 'done', '${t(10)}', '${t(5)}')`);
  assert.match(reasonFor(cfg, cfg.agents[0]) ?? '', /^cadence/);
});

const fresh = async () => { const { run: sql } = await import('../src/core/store.mjs'); sql('DELETE FROM jobs'); kv('limit:until', null); kv('auth:until', null); return sql; };

test('a job that cannot start fails alone: the jobs behind it still start', async () => {
  await fresh();
  const cfg = { ...base, runner: { ...base.runner, maxSessions: 2 }, agents: [{ id: 'noprompt', every: 1 }, { id: 'nightly', every: 1 }] };
  const runner = fakeRunner();
  const d = createDispatcher({ cfg, runner });
  assert.equal(d.plan().length, 2);
  assert.deepEqual(d.start().map((s) => s.agent), ['nightly']);
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'noprompt'").status, 'failed');
  assert.match(get("SELECT summary FROM runs WHERE agent = 'noprompt' AND result = 'failed'").summary, /could not start: .*no prompt file/);
  runner.started.at(-1).end();
  await new Promise((r) => setImmediate(r));
});

test('two dispatchers on one store: a live session is not requeued, the session cap counts both, a dead one is reaped', async () => {
  const sql = await fresh();
  const cfg = { ...base, agents: [{ id: 'nightly', every: 1 }, { id: 'slotted', every: 1 }] };
  const r1 = fakeRunner(); const r2 = fakeRunner();
  const d1 = createDispatcher({ cfg, runner: r1 }); const d2 = createDispatcher({ cfg, runner: r2 });
  assert.equal(d1.plan().length, 2);
  assert.deepEqual(d1.start().map((s) => s.agent), ['nightly']); // maxSessions 1; the fake session's pid 1 is alive
  d2.recover();
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'nightly'").status, 'running');
  assert.deepEqual(d2.start(), []);
  assert.equal(r2.started.length, 0);
  // Its process is gone and it logged nothing: back to the queue.
  sql("UPDATE jobs SET pid = 999999999 WHERE agent = 'nightly'");
  d2.recover();
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'nightly'").status, 'queued');
  // Its process is gone but the agent logged its run: the work is done, it is not run a second time.
  sql("UPDATE jobs SET status = 'running', pid = 999999999, started = ? WHERE agent = 'nightly'", minutesAgo(10));
  logRun({ agent: 'nightly', result: 'done', summary: 'shipped' });
  d2.recover();
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'nightly'").status, 'done');
  r1.started[0].end();
  await new Promise((r) => setImmediate(r));
});

test('slots missed while the dispatcher was down: the newest one runs, the earlier ones do not run after it', async () => {
  await fresh();
  const cfg = { ...base, agents: [{ id: 'slotted', at: ['08:00', '12:00', '16:00'] }] };
  const at = new Date(2026, 0, 5, 18, 0);
  assert.equal(reasonFor(cfg, cfg.agents[0], at), 'slot 16:00');
  const d = createDispatcher({ cfg, runner: fakeRunner() });
  assert.deepEqual(d.plan(at).map((p) => p.reason), ['slot 16:00']);
  all("UPDATE jobs SET status = 'done' WHERE agent = 'slotted'");
  assert.deepEqual(d.plan(at), []);
});

test('a redo item the agent cannot close is retried with a doubling wait, not every 30 min for ever', async () => {
  const sql = await fresh();
  const agent = { id: 'redoer' };
  const cfg = { ...base, agents: [agent] };
  const id = redoAdd('redoer', 'the fix has no test');
  assert.equal(reasonFor(cfg, agent), `redo ${id}`);
  const ran = (minAgo) => sql("INSERT INTO jobs (agent, reason, status, created) VALUES ('redoer', ?, 'done', ?)", `redo ${id}`, minutesAgo(minAgo));
  ran(31);
  assert.equal(reasonFor(cfg, agent), `redo ${id}`); // first retry after 30 min
  ran(31);
  assert.equal(reasonFor(cfg, agent), null); // two runs did not close it: the next waits 60 min
  assert.equal(reasonFor(cfg, agent, new Date(Date.now() + 30 * 60e3)), `redo ${id}`);
  for (let i = 0; i < 8; i++) ran(31);
  assert.equal(reasonFor(cfg, agent, new Date(Date.now() + 23 * 3600e3)), null);
  assert.equal(reasonFor(cfg, agent, new Date(Date.now() + 24 * 3600e3)), `redo ${id}`); // never more than a day apart
});

test('a session that ends holds no claim: the next agent is not refused for hours', async () => {
  await fresh();
  const cfg = { ...base, agents: [{ id: 'nightly', every: 1 }] };
  const runner = fakeRunner();
  const d = createDispatcher({ cfg, runner });
  d.plan(); d.start();
  assert.equal(claim('K-1', 'nightly', { what: 'the fix' }).ok, true);
  assert.equal(claim('K-2', 'owner').ok, true);
  assert.equal(claim('K-1', 'triage').ok, false);
  runner.started.at(-1).end();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(claims().map((c) => c.key), ['K-2']);
  assert.equal(claim('K-1', 'triage').ok, true);
});

test('a session that only mentions a rate limit or an API key in its work is not a usage limit or a refused credential', async () => {
  await fresh();
  const cfg = { ...base, agents: [{ id: 'nightly', every: 1 }] };
  const noise = `${'reading the thread: we hit the rate limit of the vendor, resets 9am; they saw Invalid API key\n'.repeat(3)}${'line\n'.repeat(30)}`;
  const runner = { ...fakeRunner(), limitReset: (out) => (/rate limit/.test(out) ? new Date(Date.now() + 36e5) : null),
    start: () => ({ pid: 1, done: Promise.resolve({ code: 0, output: noise, trace: { last: 'closed the item', tokens: { weighted: 10 } } }), kill() {} }) };
  const d = createDispatcher({ cfg, runner });
  d.plan(); d.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(get("SELECT status FROM jobs WHERE agent = 'nightly'").status, 'done');
  assert.equal(kv('limit:until'), null);
  assert.equal(kv('auth:until'), null);
});

test('a failing inbox rule does not stop the agents: the tick still plans and starts on the inbox it has', async () => {
  const sql = await fresh();
  const cfg = { ...base, agents: [{ id: 'nightly', every: 1 }] };
  const logged = [];
  const runner = fakeRunner();
  const d = createDispatcher({ cfg, runner, log: (m) => logged.push(m) });
  sql('ALTER TABLE alerts RENAME TO alerts_gone');
  try {
    const r = await d.tick();
    assert.deepEqual(r.started.map((s) => s.agent), ['nightly']);
    assert.equal(r.inbox, null);
    assert.ok(logged.some((m) => /derive failed: .*alerts/.test(m)));
  } finally { sql('ALTER TABLE alerts_gone RENAME TO alerts'); }
  runner.started.at(-1).end();
  await new Promise((r) => setImmediate(r));
});

test('dueTodo: a task never started goes first, then the one whose last session is oldest; a key waits after its session; busy keys and a full cap start nothing', () => {
  const now = Date.parse('2026-01-05T10:00:00Z'); const ago = (m) => new Date(now - m * 60e3).toISOString();
  const pick = (seen, o) => dueTodo(['A', 'B', 'C', 'D'], seen, { now, free: 2, ...o }).join('');
  assert.equal(pick({}), 'AB');
  assert.equal(pick({ A: ago(300), B: ago(500) }), 'CD');
  assert.equal(pick({ A: ago(300), B: ago(500), C: ago(10), D: ago(20) }), 'BA');
  assert.equal(pick({ A: ago(30), B: ago(30), C: ago(30), D: ago(239) }), '');
  assert.equal(pick({}, { busy: ['A', 'C'] }), 'BD');
  assert.equal(pick({}, { free: 0 }), '');
  assert.equal(taskJob('todo K-7'), 'K-7');
  assert.equal(taskJob('cadence every 60 min'), null);
});

test('task sessions: each todo task of the agent gets its own session beside the agent\'s own run, with its own claims and run line', async () => {
  await fresh();
  mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, status, extra = '') => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: nightly\n${extra}\n`);
  task('TS-1', 'todo'); task('TS-2', 'todo'); task('TS-3', 'todo'); task('TS-4', 'todo', 'stuck: the owner decides the scope'); task('TS-5', 'doing');
  writeFileSync(join(HOME, 'workspace/tasks/TS-6.md'), '# TS-6 someone else\nstatus: todo\nowner: alice\n');
  assert.equal(claim('TS-2', 'owner').ok, true); // the owner works it by hand
  const cfg = { ...base, runner: { ...base.runner, maxSessions: 1 }, agents: [{ id: 'nightly', every: 1, taskSessions: { max: 2 } }] };
  const runner = fakeRunner();
  const d = createDispatcher({ cfg, runner });
  assert.deepEqual(d.plan().map((p) => p.reason).sort(), ['cadence every 1 min', 'todo TS-1', 'todo TS-3']);
  assert.equal(d.start().length, 3, 'two task sessions start beside the one session the shared cap allows');
  const k1 = runner.started.find((s) => /Why now: todo TS-1\./.test(s.prompt));
  assert.match(k1.prompt, /decide it yourself now when you are confident and the answer is clear/, 'a task session decides at once what is clear, it does not wait for the owner');
  assert.equal(k1.env.HQ_TASK, 'TS-1');
  assert.match(k1.prompt, /This run works ONLY TS-1/);
  assert.equal(runner.started.find((s) => /Why now: cadence/.test(s.prompt)).env.HQ_TASK, undefined);
  assert.deepEqual(d.plan(), [], 'nothing new while the cap is full and every other task is held, stuck or not todo');
  assert.equal(claim('TS-1', 'nightly@TS-1').ok, true);
  assert.equal(claim('checkout:app', 'nightly').ok, true);
  logRun({ agent: 'nightly', task: 'TS-1', result: 'done', summary: 'TS-1 built' });
  k1.end();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(claims().map((c) => c.key).filter((k) => /^(TS-|checkout:)/.test(k)).sort(), ['TS-2', 'checkout:app'], 'only the ended task session\'s claims are dropped');
  assert.equal(get("SELECT result FROM sessions WHERE reason = 'todo TS-1'").result, 'done');
  assert.equal(get("SELECT status FROM jobs WHERE reason LIKE 'cadence%'").status, 'running', 'the task session\'s run line is not taken for the agent\'s own run');
  assert.equal(all("SELECT 1 FROM runs WHERE agent = 'nightly' AND task = 'TS-1'").length, 1, 'the dispatcher adds no "ended without hq log" run for a task session that logged');
});

test('a task answering a teammate ask (ask: line) has its own slots beside plain todo tasks and its session is told to build it and answer the thread', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, body) => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: todo\nowner: asker\n${body}\n`);
  task('AK-1', ''); task('AK-2', 'ask: https://chat.example.com/archives/C1/p1'); task('AK-3', 'ask: https://chat.example.com/archives/C1/p2\nstuck: the owner decides');
  const agent = { id: 'asker', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 1 } };
  assert.deepEqual(todoKeys({ ...agent, taskSessions: { max: 1, askMax: 0 } }), ['AK-2'], 'no ask lane: the asked task takes the one slot before an older plain todo task');
  assert.deepEqual(todoKeys(agent), ['AK-2', 'AK-1'], 'ask lane: both start; a stuck asked task waits like any stuck task');
  const job = (reason, status, at) => run('INSERT INTO jobs (agent, reason, status, created, not_before, started, ended) VALUES (?, ?, ?, ?, ?, ?, ?)', 'asker', reason, status, at, at, at, status === 'done' ? at : null);
  job('todo AK-1', 'running', new Date().toISOString());
  assert.deepEqual(todoKeys(agent), ['AK-2'], 'the plain slot is taken by a running session: the ask still starts');
  job('todo AK-2', 'done', new Date(Date.now() - 30 * 60e3).toISOString());
  assert.deepEqual(todoKeys(agent), [], 'an ask waits askRepeatMin after its session');
  assert.deepEqual(todoKeys(agent, new Date(Date.now() + 31 * 60e3)), ['AK-2'], 'then it starts again, long before repeatMin');
  const cfg = { ...base, agents: [agent] };
  assert.match(composePrompt(cfg, agent, 'todo AK-2'), /TEAMMATE ASK: AK-2 answers a teammate's ask \(https:\/\/chat\.example\.com\/archives\/C1\/p1\)/);
  assert.doesNotMatch(composePrompt(cfg, agent, 'todo AK-1'), /TEAMMATE ASK/);
});

test('no task stays stuck past 7 days: it goes first into the task sessions as an UNSTICK run that is told its twin and must decide it; a parked task has no clock', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, body) => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: todo\nowner: capper\n${body}\n`);
  task('UC-1', 'stuck: the owner decides which rule we build'); task('UC-2', 'stuck: waits for the vendor contract\nparked: 2026-01-02, the vendor owes the signed contract'); task('UC-3', '');
  const sink = sinkFor('cap');
  sink.issue({ key: 'UC-1', title: 'Auction auto-renew: relist for 7 days when an auction closes with no active bidder', state: 'Todo', stateType: 'unstarted' });
  sink.issue({ key: 'UC-90', title: 'Auction auto-relist', state: 'Done', stateType: 'completed' });
  const agent = { id: 'capper', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 1 } };
  const day = (n) => new Date(Date.now() + n * 864e5);
  assert.deepEqual(overStuck(agent, day(0)), [], 'the clock starts when the stuck line is first seen');
  assert.deepEqual(todoKeys(agent, day(0)), ['UC-3']);
  task('UC-1', 'stuck: still the owner, asked again'); // rewriting the line does not restart the clock
  assert.deepEqual(overStuck(agent, day(8)).map((o) => [o.key, o.days]), [['UC-1', 8]]);
  assert.deepEqual(todoKeys(agent, day(8)), ['UC-1'], 'past the cap it is first in line');
  const cfg = { ...base, agents: [agent] };
  assert.match(composePrompt(cfg, agent, 'todo UC-1'), /Stuck, and possibly built already as UC-90 \[Done\] "Auction auto-relist"/);
  assert.doesNotMatch(composePrompt(cfg, agent, 'todo UC-3'), /Stuck, and possibly built already|UNSTICK: UC-3/, 'twins are looked for when a task is stuck, not before');
  kv('stuck-since', JSON.stringify({ 'UC-1': day(-9).toISOString() }));
  assert.match(composePrompt(cfg, agent, 'todo UC-1'), /UNSTICK: UC-1 has been stuck 9 days; the cap is 7\. This run ends with it DECIDED, by you; the owner is not asked/);
  // A capped task that already had a session (5 h ago, past the 4 h repeat wait) still goes before a todo task that never had one.
  const later = new Date(Date.now() + 2 * 864e5); const fiveHoursBefore = new Date(later.getTime() - 5 * 36e5).toISOString();
  run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('capper', 'todo UC-1', 'done', ?, ?, ?)", fiveHoursBefore, fiveHoursBefore, fiveHoursBefore);
  assert.deepEqual(todoKeys(agent, later), ['UC-1'], 'a todo task with no session does not jump the UNSTICK run');
  assert.deepEqual(todoKeys({ ...agent, taskSessions: { max: 2 } }, later), ['UC-1', 'UC-3']);
});

test('a stuck line that waits for a closed task holds nothing: the task gets its session, told to remove the line', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, body, status = 'todo') => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: freer\n${body}\n`);
  const sink = sinkFor('fr');
  sink.issue({ key: 'FR-90', title: 'the blocker', state: 'Done', stateType: 'completed' }); sink.issue({ key: 'FR-91', title: 'open blocker', state: 'Todo', stateType: 'unstarted' });
  task('FR-1', 'stuck: waits for FR-90, same state file'); task('FR-2', 'stuck: waits for FR-90 and FR-91'); task('FR-3', 'stuck: FR-90 is live, the vendor still has to answer'); task('FR-4', 'stuck: waits for FR-77'); task('FR-5', 'stuck: waits for FR-90\nparked: the vendor owes the contract');
  const agent = { id: 'freer', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  assert.deepEqual(todoKeys(agent), ['FR-1'], 'an open or unknown blocker, a key only mentioned and a parked task stay out');
  const cfg = { ...base, agents: [agent] };
  assert.match(composePrompt(cfg, agent, 'todo FR-1'), /FREED: FR-1 waited for FR-90, which is closed/);
  assert.doesNotMatch(composePrompt(cfg, agent, 'todo FR-2'), /FREED: FR-2/);
});

test('a task freed by its closed blocker gets its session in every open status, not only as todo', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, status, link = 'https://git.example.com/api/pull/1') => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: opener\nlink: ${link}\nstuck: waits for FS-90\n`);
  sinkFor('fs').issue({ key: 'FS-90', title: 'the blocker', state: 'Done', stateType: 'completed' });
  task('FS-1', 'blocked'); task('FS-2', 'review'); task('FS-3', 'doing'); task('FS-4', 'done'); task('FS-5', 'doing', '');
  const agent = { id: 'opener', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  assert.deepEqual(todoKeys(agent).sort(), ['FS-1', 'FS-2', 'FS-3'], 'a done one needs none; one started with no PR waits until its file is quiet, like any resume');
});

test('a task live on production whose only brake is a stuck line gets a session to close it, long before the 7-day cap', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, status, body) => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: closer\n${body}\n`);
  const live = 'live: api#12, 2026-01-02'; const stuck = 'stuck: a customer still has to confirm the ads';
  task('LV-1', 'doing', `${live}\n${stuck}`); task('LV-2', 'doing', stuck); task('LV-3', 'done', `${live}\n${stuck}`); task('LV-4', 'review', `${live}\n${stuck}\nparked: the close waits for the audit`);
  task('LV-5', 'review', `${live}\n${stuck}\nwatch-until: 2099-01-01T00:00:00Z`); task('LV-6', 'blocked', `${live}\n${stuck}`);
  const agent = { id: 'closer', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  assert.deepEqual(todoKeys(agent).sort(), ['LV-1', 'LV-6']);
  const cfg = { ...base, agents: [agent] };
  assert.match(composePrompt(cfg, agent, 'todo LV-1'), /CLOSE: LV-1 is live on production \(api#12, 2026-01-02\)/);
  assert.doesNotMatch(composePrompt(cfg, agent, 'todo LV-2'), /CLOSE: LV-2/);
  run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('closer', 'todo LV-1', 'done', ?, ?, ?)", minutesAgo(30), minutesAgo(30), minutesAgo(30));
  assert.deepEqual(todoKeys(agent), ['LV-6'], 'a session that could not close it is not repeated before repeatMin');
});

test('a task whose own production PR merged a day ago is closed even when no session wrote it down; a named blocker, a fresh merge or file, a parked or watched task stays', async () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const { kv } = await import('../src/core/store.mjs'); const { prodMerges, readProdMerges } = await import('../src/core/done-gate.mjs');
  const now = new Date(Date.now() + 2 * 864e5); const iso = (h) => new Date(now.getTime() - h * 36e5).toISOString();
  const task = (key, status, body = '') => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: drifter\nlink: https://github.com/o/api/pull/1\n${body}\n`);
  task('DR-1', 'review'); task('DR-2', 'review', 'stuck: a customer has to look'); task('DR-3', 'review', 'stuck: needs DR-90 first'); task('DR-4', 'review', 'parked: the contract');
  task('DR-5', 'review'); task('DR-6', 'done'); task('DR-7', 'review', 'watch-until: 2099-01-01T00:00:00Z'); task('DR-8', 'review');
  const at = { pr: 'api#12', at: iso(30) };
  kv('prod-merges', JSON.stringify({ 'DR-1': at, 'DR-2': at, 'DR-3': at, 'DR-4': at, 'DR-5': { pr: 'api#13', at: iso(3) }, 'DR-6': at, 'DR-7': at }));
  const agent = { id: 'drifter', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  try {
    assert.deepEqual(todoKeys(agent, now).sort(), ['DR-1', 'DR-2']);
    assert.deepEqual(todoKeys(agent), [], 'a task file somebody just wrote is left alone');
    assert.match(closeLine('DR-1', now.getTime()), /CLOSE: DR-1 is live on production \(api#12, .*only its status, behind that merge/);
  } finally { kv('prod-merges', '{}'); }
  const pr = (o) => ({ repo: 'api', number: 1, state: 'MERGED', mergedAt: iso(30), title: 'fix: x (DR-1)', headRefName: 'x', ...o });
  assert.deepEqual(prodMerges([pr(), pr({ number: 2, mergedAt: iso(20) }), pr({ number: 3, title: 'fix: y', headRefName: 'fix/dr-2-y' }), pr({ number: 4, title: 'a (DR-3)' }), pr({ number: 5, title: 'b (DR-3)', state: 'OPEN', mergedAt: null }),
    pr({ number: 6, title: 'chore(main): release 1.2.0 (DR-9)' }), pr({ number: 7, title: 'old (DR-8)', mergedAt: iso(24 * 40) }), pr({ number: 8, title: 'c (DR-7)', state: 'CLOSED', mergedAt: null })], now.getTime()),
  { 'DR-1': { pr: 'api#2', at: iso(20) }, 'DR-2': { pr: 'api#3', at: iso(30) } });
  await assert.rejects(readProdMerges({ owner: 'o', prodBranches: { api: 'main', web: 'main' } }, async (r) => { if (r === 'web') throw new Error('down'); return []; }), /down/);
});

test('a parked task is looked at again: on the day its line names, else a week after anyone last touched it', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const day = (n) => new Date(Date.now() + n * 864e5); const iso = (n) => day(n).toISOString().slice(0, 10);
  const task = (key, body, status = 'blocked', owner = 'parker') => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: ${owner}\n${body}\n`);
  task('PK-1', `parked: ${iso(-1)}, closes on the first error line in the test log`); task('PK-2', `stuck: the launch\nparked: ${iso(-1)}, launch on ${iso(30)}`);
  task('PK-3', 'parked: the vendor owes the contract', 'done'); task('PK-4', 'parked: the vendor owes the contract', 'blocked', 'someone-else');
  const agent = { id: 'parker', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  assert.deepEqual(todoKeys(agent, day(6)), [], 'inside the week it is left alone');
  assert.deepEqual(todoKeys(agent, day(8)), ['PK-1'], 'a line that names a later day waits for that day');
  assert.deepEqual(todoKeys(agent, day(31)).sort(), ['PK-1', 'PK-2']);
  const cfg = { ...base, agents: [agent] };
  assert.match(composePrompt(cfg, agent, 'todo PK-1'), /PARKED: PK-1 waits \(.*first error line in the test log\)/);
  assert.doesNotMatch(composePrompt(cfg, agent, 'todo PK-3'), /PARKED: PK-3/);
  const at = day(7.5).toISOString();
  run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('parker', 'todo PK-1', 'done', ?, ?, ?)", at, at, at);
  assert.deepEqual(todoKeys(agent, day(8)), [], 'a look that changed nothing is not repeated within the week');
});

test('a parked task whose line names another task is looked at when that task closes, not a week later', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, why) => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: blocked\nowner: waiter\nparked: 2026-01-02, ${why}\n`);
  const issue = (key, stateType, minutes) => sinkFor('pw').issue({ key, title: 'a blocker', state: stateType, stateType, updatedAt: minutesAgo(minutes) });
  const ran = (key, from, to) => run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('waiter', ?, 'done', ?, ?, ?)", `todo ${key}`, minutesAgo(from), minutesAgo(from), minutesAgo(to));
  const agent = { id: 'waiter', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  task('PW-1', 'waits for PW-90, which adds the UTF-8 export'); task('PW-2', 'PW-90 and PW-91 go first'); task('PW-3', 'waits for PW-92'); task('PW-4', 'the vendor owes the contract');
  issue('PW-90', 'started', 900); issue('PW-91', 'started', 900); ran('PW-1', 400, 300);
  assert.deepEqual(todoKeys(agent), [], 'nothing they wait for has happened');
  issue('PW-90', 'completed', 350); // while the last session of PW-1 ran, which may have read it open
  issue('PW-92', 'completed', 350); // closed before the first sync that saw it
  assert.deepEqual(todoKeys(agent).sort(), ['PW-1', 'PW-3'], 'every task the line names is closed; a word that is no task (UTF-8) is no wait');
  assert.match(composePrompt({ ...base, agents: [agent] }, agent, 'todo PW-1'), /PARKED: PW-1 waits \(.*\)\. PW-90 is closed now\./);
  ran('PW-1', 290, 250); ran('PW-3', 290, 250);
  assert.deepEqual(todoKeys(agent), [], 'one look for each close, then the week again');
});

test('no todo task left: backlog tasks start by project, then milestone; a due todo goes first, the todo of a low project waits, a dropped task is resumed, work in progress caps it', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (key, status = 'todo', body = '') => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: backlogger\n${body}\n`);
  const sink = sinkFor('bl'); const move = { name: 'Move', priority: 2, order: 1, started: true };
  const issue = (key, plan, stateType = 'backlog') => sink.issue({ key, title: key, state: stateType, stateType, plan });
  const ms = (order) => ({ name: `Phase ${order}`, order });
  for (const k of ['BL-1', 'BL-2', 'BL-3', 'BL-4', 'BL-5', 'BL-6', 'BL-7']) task(k);
  issue('BL-1', { priority: 1 }); issue('BL-2', { priority: 0, project: move, milestone: ms(2) }); issue('BL-3', { priority: 0, project: move, milestone: ms(1) });
  issue('BL-4', { priority: 2, project: move, milestone: ms(1) }); issue('BL-5', { priority: 1, project: { name: 'Idea', priority: 1, order: 0 } });
  issue('BL-6', { priority: 1, project: move, milestone: ms(1), blockedBy: ['BL-3'] }); issue('BL-7', {}, 'unstarted');
  const agent = { id: 'backlogger', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  assert.deepEqual(todoKeys(agent), ['BL-7', 'BL-4', 'BL-3', 'BL-5', 'BL-1'], 'a later milestone waits for the earlier one');
  task('BL-3', 'todo', 'stuck: waits for the vendor'); task('BL-4', 'todo', 'stuck: waits for the vendor'); assert.ok(todoKeys(agent).includes('BL-2'), 'what is left there waits on someone else: the next milestone opens');
  task('BL-3'); task('BL-4');
  issue('BL-30', { project: move, milestone: ms(1) }); assert.ok(!todoKeys(agent).includes('BL-30')); // someone else's issue, no task file
  assert.deepEqual(todoKeys({ ...agent, taskSessions: { max: 1 } }), ['BL-7'], 'a due todo takes the slot');
  assert.deepEqual(todoKeys({ ...agent, taskSessions: { max: 9, backlogWip: 0 } }), ['BL-7'], 'backlogWip 0 keeps the backlog out');
  const cfg = { ...base, agents: [agent] };
  assert.match(composePrompt(cfg, agent, 'todo BL-3'), /BACKLOG: no todo task was waiting, so BL-3 is next .*project: Move; milestone: Phase 1/);
  assert.doesNotMatch(composePrompt(cfg, agent, 'todo BL-7'), /- BACKLOG: no todo/);
  issue('BL-3', { project: move, milestone: ms(1) }, 'completed'); issue('BL-4', { project: move, milestone: ms(1) }, 'completed'); issue('BL-6', { project: move, milestone: ms(1) }, 'completed');
  for (const k of ['BL-3', 'BL-4', 'BL-6', 'BL-7']) task(k, 'done');
  assert.deepEqual(todoKeys(agent), ['BL-2', 'BL-5', 'BL-1'], 'the next milestone opens once the earlier one is done, also while someone else still has an issue there');
  const low = { name: 'Low', priority: 4, order: 2, started: true };
  task('BL-8'); task('BL-9'); issue('BL-8', { priority: 4, project: low }, 'unstarted'); issue('BL-9', { priority: 2, project: low }, 'unstarted');
  assert.deepEqual(todoKeys(agent), ['BL-9', 'BL-2', 'BL-8', 'BL-5', 'BL-1'], "a low project's todo waits behind a high project's backlog, unless it is high itself");
  task('BL-3', 'doing'); const later = new Date(Date.now() + 5 * 36e5);
  assert.equal(todoKeys(agent).includes('BL-3'), false, 'just started: left alone');
  assert.equal(todoKeys(agent, later)[0], 'BL-3', 'dropped in doing: resumed first');
  const ended = (min) => new Date(Date.now() - min * 60e3).toISOString(); const past = (min) => run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('backlogger', 'todo BL-3', 'done', ?, ?, ?)", ended(min), ended(min), ended(min));
  past(11); assert.equal(todoKeys(agent)[0], 'BL-3', 'its session ended 11 min ago: back at once');
  assert.match(composePrompt(cfg, agent, 'todo BL-3'), /RESUME: BL-3 is started and not finished/); assert.doesNotMatch(composePrompt(cfg, agent, 'todo BL-3'), /file the rest/);
  for (let n = 0; n < 3; n++) past(11);
  assert.equal(todoKeys(agent).includes('BL-3'), false, 'four sessions left it: every 4 h from now on'); assert.match(composePrompt(cfg, agent, 'todo BL-3'), /file the rest as its own task/);
  task('BL-3', 'doing', 'link: https://github.com/o/r/pull/5');
  assert.equal(todoKeys(agent, later).includes('BL-3'), false, 'a PR is open: not dropped');
  for (const k of ['BL-8', 'BL-9']) task(k, 'done');
  for (const k of ['BL-3', 'BL-4', 'BL-6']) task(k, 'doing');
  assert.deepEqual(todoKeys(agent), [], 'three tasks in work: nothing new from the backlog');
  task('BL-3', 'doing', 'stuck: waits for the vendor');
  assert.equal(todoKeys(agent).length, 3, 'a stuck one does not count');
});

test('a planned or canceled project is not worked: no session by any path, and a job queued before the project moved is dropped', async () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const { run, all } = await import('../src/core/store.mjs'); const { dropOffProjectJobs } = await import('../src/core/dispatcher.mjs');
  const { planOf } = await import('../src/adapters/tracker/linear.mjs'); const { offProject } = await import('../src/core/backlog.mjs');
  const task = (key, status = 'todo', body = '') => writeFileSync(join(HOME, `workspace/tasks/${key}.md`), `# ${key} a task\nstatus: ${status}\nowner: offer\n${body}\n`);
  const sink = sinkFor('off'); const proj = (type) => planOf({ priority: 1, project: { name: 'Cutover', priority: 1, sortOrder: 0, status: { type } } });
  assert.deepEqual(['planned', 'canceled', 'backlog', 'started', 'paused', 'completed'].map((t) => proj(t).project.off ?? '-'), ['planned', 'canceled', '-', '-', '-', '-']);
  assert.equal(offProject(proj('planned')), 'Cutover is planned'); assert.equal(offProject({ priority: 1 }), null); assert.equal(offProject(undefined), null);
  const issue = (key, plan, stateType = 'unstarted') => sink.issue({ key, title: key, state: stateType, stateType, plan });
  task('OF-1'); task('OF-2', 'todo', 'ask: a teammate waits'); task('OF-3', 'doing'); task('OF-4'); task('OF-5', 'todo');
  issue('OF-1', proj('planned')); issue('OF-2', proj('canceled')); issue('OF-3', proj('planned'), 'started'); issue('OF-4', proj('started')); issue('OF-5', proj('planned'), 'backlog');
  const agent = { id: 'offer', prompt: 'playbook/agents/developer.md', every: 600, taskSessions: { max: 9 } };
  assert.deepEqual(todoKeys(agent), ['OF-4'], 'todo, ask, resume and backlog tasks of a planned or canceled project get no session');
  const q = (reason, who = 'offer') => Number(run("INSERT INTO jobs (agent, reason, status, created) VALUES (?, ?, 'queued', ?)", who, reason, new Date().toISOString()).lastInsertRowid);
  const ids = [q('todo OF-1'), q('todo OF-4'), q('cadence'), q('todo OF-1', 'other')];
  assert.deepEqual(dropOffProjectJobs(agent).map((j) => `${j.id}:${j.key}:${j.why}`), [`${ids[0]}:OF-1:Cutover is planned`]);
  assert.deepEqual(ids.map((id) => all('SELECT status FROM jobs WHERE id = ?', id)[0].status), ['dropped', 'queued', 'queued', 'queued'], 'only the off key of this agent is dropped');
});

test('linear: an issue carries its project, milestone, priority, parent and blockers as `plan`', async () => {
  const { planOf } = await import('../src/adapters/tracker/linear.mjs');
  assert.deepEqual(planOf({ priority: 2, project: { name: 'P', priority: 1, sortOrder: 4, status: { type: 'started' } }, projectMilestone: { name: 'M', sortOrder: 1 }, parent: { identifier: 'K-1' }, inverseRelations: { nodes: [{ type: 'blocks', issue: { identifier: 'K-2' } }, { type: 'related', issue: { identifier: 'K-3' } }] } }),
    { priority: 2, project: { name: 'P', priority: 1, order: 4, started: true, paused: false }, milestone: { name: 'M', order: 1 }, parent: 'K-1', blockedBy: ['K-2'] });
  assert.deepEqual(planOf({}), { priority: 0, blockedBy: [] });
});

test('hq log: a task session cannot end with its task started, no PR and no blocker; a `resume:` line ends it as partial, never as done', () => {
  init(HOME); mkdirSync(join(HOME, 'workspace/tasks'), { recursive: true });
  const task = (body) => writeFileSync(join(HOME, 'workspace/tasks/UF-1.md'), `# UF-1 a task\nstatus: doing\nowner: finisher\n${body}\n`);
  const end = (result, key = 'UF-1') => spawnSync(process.execPath, ['--no-warnings', join(import.meta.dirname, '../bin/hq.mjs'), 'log', '--agent', 'finisher', '--result', result], { encoding: 'utf8', env: { ...process.env, HQ_HOME: HOME, HQ_TASK: key } });
  task(''); assert.equal(end('partial').status, 1); assert.match(end('partial').stderr, /UF-1 is started and not finished/);
  task('resume: app checkout, branch feat/x, the parser works; next: the report'); assert.equal(end('done').status, 1); assert.equal(end('partial').status, 0, end('partial').stderr);
  task('stuck: the vendor owes the key'); assert.equal(end('partial').status, 0);
  task('link: https://github.com/o/r/pull/5'); assert.equal(end('done').status, 0);
});

test('a session the usage limit killed is continued after the reset; one that did nothing, or a runner that cannot resume, starts fresh', async () => {
  const sql = await fresh();
  const cfg = { ...base, agents: [{ id: 'nightly', every: 1 }] };
  const started = [];
  const make = (resumes, tools) => ({
    resumes, limitReset: (out) => (/usage limit/.test(out) ? new Date(Date.now() + 36e5) : null),
    start(o) { let end; const done = new Promise((r) => { end = r; }); started.push({ ...o, end: () => end({ code: 1, output: 'usage limit reached', trace: { sessionId: 'sess-1', tools, last: 'usage limit reached' } }) }); return { pid: 1, done, kill() {} }; },
  });
  const again = async (resumes, tools) => {
    sql('DELETE FROM jobs'); kv('limit:until', null); started.length = 0;
    const d = createDispatcher({ cfg, runner: make(resumes, tools) });
    d.plan(); d.start(); started[0].end();
    await new Promise((r) => setImmediate(r));
    kv('limit:until', null); sql('UPDATE jobs SET not_before = ?', new Date(Date.now() - 1000).toISOString());
    d.start();
    return started[1];
  };
  const on = await again(true, { Bash: 2 });
  assert.equal(on.resume, 'sess-1');
  assert.match(on.prompt, /Continue the same run/);
  const empty = await again(true, {});
  assert.equal(empty.resume, null);
  assert.match(empty.prompt, /Why now/);
  assert.equal((await again(false, { Bash: 2 })).resume, null);
  sql('DELETE FROM jobs'); kv('limit:until', null);
});

test('a task inside its post-deploy watch gets no session until the watch ends', async () => {
  const sql = await fresh();
  const agent = { id: 'watcher', taskSessions: { max: 9 } };
  const p = join(HOME, 'workspace/tasks/WATCH-1.md');
  const write = (until) => writeFileSync(p, `# WATCH-1 x\nstatus: todo\nowner: watcher\nwatch-until: ${until}\n`);
  write(new Date(Date.now() + 36e5).toISOString());
  assert.ok(!todoKeys(agent).includes('WATCH-1'));
  write(new Date(Date.now() - 36e5).toISOString());
  assert.ok(todoKeys(agent).includes('WATCH-1'));
  const { rmSync } = await import('node:fs'); rmSync(p); sql('DELETE FROM jobs');
});

test('a task session gets the expectations without the bullets for an agent\'s own run, each named in one line; the own run gets them whole', () => {
  const agent = base.agents[0];
  const own = composePrompt(base, agent, 'test'); const task = composePrompt(base, agent, 'todo EX-1');
  assert.match(own, /One short digest per working day/); assert.doesNotMatch(own, /<!-- \/?only/);
  assert.doesNotMatch(task, /One short digest per working day|Cheap no-model probes run often/);
  assert.equal((task.match(/not sent, .*Text: playbook\/expectations\.md, "only:own"/g) ?? []).length, 3);
  for (const keep of [/## E6 /, /Every claim has proof/, /Quiet by default/, /Production is read-only for agents/, /No secret in a repo/]) assert.match(task, keep);
});
