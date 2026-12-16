import { HOME } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { census, verdicts, open, start, close, stateOf, due, localDay, localSlot, auditSlot, isAgentCode } from '../src/core/audit.mjs';
import { twins, unseenTwins } from '../src/core/twins.mjs';
import { loadConfig, validate } from '../src/core/config.mjs';
import { init, logRun, redoAdd } from '../src/core/workspace.mjs';
import { upsert, run } from '../src/core/store.mjs';

const now = Date.parse('2026-03-04T08:00:00Z');
const d = (n) => now - n * 864e5;
const agents = [{ id: 'triage', kind: 'builder', reviewedBy: 'supervisor' }, { id: 'supervisor', kind: 'reviewer' }, { id: 'manager', kind: 'manager', enabled: false }, { id: 'auditor', kind: 'reviewer' }];

test('the census has a row for every agent, the reviewers, the manager and the auditor itself included', () => {
  const rows = census({ agents, nowMs: now, redo: [{ id: 'R-3', to: 'triage', what: 'x' }],
    runs: [{ agent: 'triage', result: 'failed', ended: new Date(d(1)).toISOString() }, { agent: 'triage', result: 'done', ended: new Date(d(0.5)).toISOString(), file: 'runs/triage/a.md' }, { agent: 'triage', result: 'done', ended: new Date(d(30)).toISOString() }] });
  for (const a of agents) assert.ok(rows.some((r) => r.id === `AGENT:${a.id}`), a.id);
  const f = rows.find((r) => r.id === 'AGENT:triage').facts;
  assert.match(f, /1 done, 0 partial, 0 idle, 1 failed/);
  assert.match(f, /last real run 12 h ago \(runs\/triage\/a\.md\); 1 open redo item\(s\) \(R-3\); builder, checked by supervisor/);
  assert.match(rows.find((r) => r.id === 'AGENT:manager').facts, /off in the config/);
});

test('an open task is marked when it has no task file, no line for 7 days, a stale stuck line, or is done here and open in the tracker; the others are listed in the cover row', () => {
  const task = (key, o = {}) => ({ key, stage: 'todo', stuck: '', done: [], mtime: d(1), ...o });
  const rows = census({ nowMs: now, issues: ['K-1', 'K-2', 'K-3', 'K-4', 'K-5'].map((key) => ({ key, title: key, state: 'Todo' })),
    tasks: [task('K-2', { mtime: d(9) }), task('K-3', { mtime: d(12), stuck: 'waits for the vendor' }), task('K-4', { stage: 'done' }), task('K-5')] });
  const f = (id) => rows.find((r) => r.id === id)?.facts ?? '';
  assert.match(f('WORK:K-1'), /no task file/);
  assert.match(f('WORK:K-2'), /no session has written a line about it for 9 d/);
  assert.match(f('WORK:K-3'), /stuck, last written 12 d ago/);
  assert.match(f('WORK:K-4'), /says done and the tracker still has it open/);
  assert.equal(rows.some((r) => r.id === 'WORK:K-5'), false);
  assert.match(f('COVER:work'), /5 open issue\(s\) read, 4 marked above, 1 with no mark: K-5 Todo/);
});

test('open redo items, long-owed jobs, each finding and a full disk are rows; a fresh job and a roomy disk are not', () => {
  const rows = census({ nowMs: now, diskFreeGb: 0.3, redo: [{ id: 'R-1', to: 'triage', what: 'again' }],
    queued: [{ id: 7, agent: 'triage', reason: 'cadence', created: new Date(now - 8 * 36e5).toISOString() }, { id: 8, agent: 'triage', reason: 'x', created: new Date(now - 36e5).toISOString() }],
    findings: [{ kind: 'failing', text: 'triage failed 3 in a row' }, { kind: 'starved', text: 'a job waits' }] });
  const ids = rows.map((r) => r.id);
  for (const id of ['REDO:R-1', 'QUEUE:7', 'BOARD:failing:1', 'BOARD:starved:2', 'HOST:disk']) assert.ok(ids.includes(id), id);
  assert.equal(ids.includes('QUEUE:8'), false);
  assert.equal(census({ nowMs: now, diskFreeGb: 40 }).some((r) => r.kind === 'HOST'), false);
  assert.equal(new Set(ids).size, ids.length);
});

test('the audit stays open for a row with no verdict, a ? line, thin evidence or a miss nothing carries', () => {
  const rows = [{ id: 'AGENT:triage' }, { id: 'WORK:K-1' }, { id: 'HOST:disk' }];
  const left = (l2, l3) => open(rows, verdicts(`- AGENT:triage | ok | read runs/triage/a.md, PR 12 is merged as it says | \n${l2}\n${l3}\n`)).map((x) => x.id).join();
  assert.equal(left('- WORK:K-1 | ? | | ', ''), 'WORK:K-1,HOST:disk');
  assert.equal(left('- WORK:K-1 | ok | fine | ', '- HOST:disk | miss | df shows 0.3 GB free, the floor is 10 | someone should look'), 'WORK:K-1,HOST:disk');
  assert.equal(left('- WORK:K-1 | miss | never picked in 9 days, the file is a stub | fixed 1a2b3c4 in the dispatcher gate; leak: dispatcher fixed 1a2b3c4', '- HOST:disk | miss | df shows 0.3 GB free, the floor is 10 | owner: delete the old dumps? leak: owner only the owner deletes'), '');
  assert.equal(left('- WORK:K-1 | stale | closed in the tracker this morning | ', '- HOST:disk | ok | df shows 40 GB free now, checked 15:00 | '), '');
});

test('census, close and the log gate work end to end on a home: the audit is due until every row is ruled on', () => {
  init();
  const cfg = loadConfig();
  upsert('issues', { source: 'demo', key: 'K-9', title: 'never picked', state: 'Todo', state_type: 'unstarted', assignee: 'u-owner' }, 'source, key');
  upsert('issues', { source: 'demo', key: 'K-8', title: 'a duplicate', state: 'Duplicate', state_type: 'duplicate', assignee: 'u-owner' }, 'source, key');
  logRun({ agent: 'triage', result: 'done', summary: 's', body: 'b' });
  redoAdd('triage', 'answer the ask again');
  const day = localSlot();
  const r = start(cfg, { findings: [{ kind: 'failing', text: 'x' }] });
  assert.ok(r.rows.some((x) => x.id === 'WORK:K-9') && !r.rows.some((x) => x.id === 'WORK:K-8'), JSON.stringify(r.rows.map((x) => x.id)));
  assert.ok(['AGENT:triage', 'AGENT:supervisor', 'COVER:work', 'BOARD:failing:1'].every((id) => r.rows.some((x) => x.id === id)));
  assert.ok(r.rows.some((x) => x.kind === 'REDO'));
  assert.equal(close().closed, false);
  assert.equal(stateOf(day).closed, null);
  const hq = (...a) => spawnSync(process.execPath, ['--no-warnings', join(import.meta.dirname, '../bin/hq.mjs'), ...a], { encoding: 'utf8', env: { ...process.env, HQ_HOME: HOME } });
  const refused = hq('log', '--agent', 'auditor', '--result', 'done');
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /the audit is not closed/);
  const sheet = join(HOME, 'workspace/audits', `${day}.md`);
  writeFileSync(sheet, readFileSync(sheet, 'utf8').replace(/^- (\S+) \| \? \| \| $/gm, '- $1 | ok | read the source today and it is where it should be | '));
  start(cfg, { findings: [{ kind: 'failing', text: 'x' }] }); // a second census keeps the verdicts already written
  const c = close();
  assert.equal(c.closed, true, JSON.stringify(c.left));
  assert.equal(c.counts.ok, c.counts.rows);
  assert.ok(stateOf(day).closed);
  if (new Date().getDay() >= 1 && new Date().getDay() <= 5) assert.equal(due(), false);
  assert.equal(due(new Date('2026-03-07T10:00:00')), false); // a Saturday
});

test('close and status follow the audit a run opened when the 3-hour slot rolls over mid-run', () => {
  // A run that starts 30 min before a slot boundary and works past it must still close its own audit, and `hq log` must see it closed.
  const before = new Date(); before.setHours(11, 35, 0, 0); const after = new Date(before); after.setHours(12, 40, 0, 0);
  const cfg = loadConfig();
  const opened = localSlot(before);
  const r = start(cfg, { d: before });
  assert.equal(r.day, opened);
  const sheet = join(HOME, 'workspace/audits', `${opened}.md`);
  writeFileSync(sheet, readFileSync(sheet, 'utf8').replace(/^- (\S+) \| \? \| \| $/gm, '- $1 | ok | read the source today and it is where it should be | '));
  assert.equal(auditSlot(after), opened);
  const c = close(after);
  assert.equal(c.closed, true, JSON.stringify(c.left));
  assert.ok(stateOf(opened).closed);
});

test('every agent in the example and the demo config is valid and has its procedure', () => {
  for (const file of ['hq.config.example.json', 'hq.config.demo.json']) {
    const raw = JSON.parse(readFileSync(join(import.meta.dirname, '../config', file), 'utf8'));
    const ids = raw.agents.map((a) => a.id);
    assert.ok(ids.includes('auditor'), file);
    assert.equal(raw.agents.some((a) => a.reviewedBy === 'auditor'), false); // it audits the agents; it is not a builder's reviewer
    for (const id of ids) assert.doesNotThrow(() => readFileSync(join(import.meta.dirname, '../playbook/agents', `${id}.md`), 'utf8'), `${file}: ${id}`);
  }
  assert.deepEqual(validate(loadConfig()), []);
});

test('an issue that changed state in the tracker this week is not marked as weeks without a line: backlog time is not silence', () => {
  const task = (key, o = {}) => ({ key, stage: 'todo', stuck: '', done: [], mtime: d(27), ...o });
  const rows = census({ nowMs: now, issues: [{ key: 'M-1', title: 'm', state: 'Todo', moved_at: new Date(d(1)).toISOString() }, { key: 'M-2', title: 'm', state: 'Todo', moved_at: null }, { key: 'M-3', title: 'm', state: 'Todo', moved_at: new Date(d(1)).toISOString() }],
    tasks: [task('M-1'), task('M-2'), task('M-3', { stuck: 'waits for the vendor' })] });
  const f = (id) => rows.find((r) => r.id === id)?.facts ?? '';
  assert.equal(rows.some((r) => r.id === 'WORK:M-1'), false);
  assert.match(f('WORK:M-2'), /no session has written a line about it for 27 d/);
  assert.match(f('WORK:M-3'), /stuck, last written 27 d ago/);
});

test('a stuck issue that a started or done issue already covers by title is a row until its task file names that issue', () => {
  const I = (key, title, state, state_type) => ({ key, title, state, state_type });
  const every = [I('Q-1', 'Auction auto-renew: relist for 7 days when an auction closes with no active bidder', 'Todo', 'unstarted'), I('Q-2', 'Marketplace auto-relist', 'Done', 'completed'),
    I('Q-3', 'Auto-relist after the auction', 'Todo', 'unstarted'), I('Q-4', '[FE] Flip notifications to the new service', 'Todo', 'unstarted'), I('Q-5', '[BE] Flip notifications to the new service', 'In Progress', 'started'),
    // a real tracker repeats its product words in most titles; they name no feature and carry no weight
    ...Array.from({ length: 120 }, (_, n) => I(`F-${n}`, `Marketplace page: item${n}`, 'Done', 'completed'))];
  const found = twins('Q-1', every);
  assert.deepEqual(found.map((t) => t.key), ['Q-2'], 'unstarted work built nothing');
  assert.deepEqual(twins('Q-4', every), [], 'the FE and the BE half of one feature are not twins');
  assert.equal(unseenTwins('Q-1', '- Q-2 built it, the cap is left', found).length, 0);
  const row = (twinsOf, stuck = 'waits for an answer') => census({ nowMs: now, issues: [{ key: 'Q-1', title: 'q', state: 'Todo' }], tasks: [{ key: 'Q-1', stage: 'todo', stuck, done: [], mtime: now }], twinsOf }).find((r) => r.id === 'WORK:Q-1')?.facts ?? '';
  assert.match(row({ 'Q-1': found }), /possibly built already as Q-2 \[Done\]/);
  assert.doesNotMatch(row({ 'Q-1': [] }), /possibly built/);
  assert.equal(row({ 'Q-1': found }, ''), '', 'twins are looked for when a task is stuck, not before');
});

test('the token look-back starts at the last closed audit: at least 3 h, at most 4 days, 3 h when there is none', async () => {
  const { burnFrom } = await import('../src/core/audit.mjs'); const n = Date.parse('2026-12-17T01:30:00Z'); const h = 36e5;
  assert.equal(burnFrom('2026-12-16T11:40:00Z', n), Date.parse('2026-12-16T11:40:00Z'));
  assert.equal(burnFrom('2026-12-17T01:00:00Z', n), n - 3 * h);
  assert.equal(burnFrom('2026-12-01T00:00:00Z', n), n - 96 * h);
  assert.equal(burnFrom('', n), n - 3 * h);
});

test('every 3 hours: the slot of a time, a STATE row per maybe-live ticket, a TOKENS row per agent that ran, and a redo id or a missing commit does not close a miss', () => {
  assert.match(localSlot(new Date(2026, 2, 4, 11, 30)), /^2026-03-04T09$/);
  assert.match(localSlot(new Date(2026, 2, 4, 0, 5)), /^2026-03-04T00$/);
  const rows = census({ nowMs: now, liveStates: ['Ready for Prod'], issues: [{ key: 'K-1', state: 'Ready for Prod', title: 'a' }, { key: 'K-2', state: 'Todo', title: 'b' }],
    burn: [{ agent: 'triage', sessions: 4, noop: 3, failed: 0, since: '01:00Z' }, { agent: 'builder', sessions: 2, noop: 0, failed: 0, since: '01:00Z' }] });
  assert.ok(rows.some((r) => r.id === 'STATE:K-1') && !rows.some((r) => r.id === 'STATE:K-2'));
  assert.match(rows.find((r) => r.id === 'TOKENS:triage').facts, /MOSTLY NO-OP/);
  assert.doesNotMatch(rows.find((r) => r.id === 'TOKENS:builder').facts, /MOSTLY/);
  const one = [{ id: 'STATE:K-1' }];
  const why = (action, o) => open(one, verdicts(`- STATE:K-1 | miss | deployed yesterday, still Ready for Prod | ${action}\n`), o).map((x) => x.why).join();
  assert.match(why('R-12 to triage'), /redo item is not a fix/);
  assert.match(why('fixed 1a2b3c4'), /no leak fix/);
  assert.equal(why('fixed 1a2b3c4; leak: triage fixed 1a2b3c4'), '');
  assert.equal(why('#120 merged; leak: builder #120'), '');
  assert.equal(why('K-1 set done; leak: builder fixed 1a2b3c4'), '');
  assert.equal(why('owner: is this done? leak: owner fence'), '');
  assert.match(why('fixed 1a2b3c4', { shaOk: () => false }), /not in the workspace repo/);
});

test('the leak fix must change agent code: a commit touching only playbooks or tests is refused, unreadable files are not', () => {
  const one = [{ id: 'STATE:K-1' }];
  const files = { a1b2c3d: ['playbook/agents/builder.md', 'test/x.test.mjs'], b1b2c3d: ['src/core/dispatcher.mjs'] };
  const why = (action) => open(one, verdicts(`- STATE:K-1 | miss | deployed yesterday, still Ready for Prod | ${action}\n`), { filesOf: ({ sha }) => files[sha] ?? null }).map((x) => x.why).join();
  assert.match(why('K-1 done; leak: builder fixed a1b2c3d'), /changes no agent code/);
  assert.equal(why('K-1 done; leak: dispatcher fixed b1b2c3d'), '');
  assert.equal(why('K-1 done; leak: builder fixed c1c2c3d'), '');
  assert.ok(isAgentCode('src/core/gates.mjs') && !isAgentCode('playbook/agents/auditor.md') && !isAgentCode('test/audit.test.mjs'));
});
