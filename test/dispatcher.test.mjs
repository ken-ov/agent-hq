import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, HOME } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { createDispatcher, reasonFor, inHours, composePrompt } from '../src/core/dispatcher.mjs';
import { get, all, kv } from '../src/core/store.mjs';
import { init, logRun } from '../src/core/workspace.mjs';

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
  const cfg = { ...base, agents: [{ id: 'nightly', every: 1 }] };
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
  assert.deepEqual(d.start(), []);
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
