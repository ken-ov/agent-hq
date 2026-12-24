import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.mjs';
import { run, get, kv } from '../src/core/store.mjs';
import { init, logRun } from '../src/core/workspace.mjs';
import { claudeStreamTrace, textTrace, shellWrites } from '../src/runners/trace.mjs';
import { dossier, parseVerdict, pending, judgePending, judgeDue } from '../src/core/judge.mjs';
import { tally, changeEffect, effect, effectText, promptWeight } from '../src/core/effect.mjs';
import { failsInRow, attention, stageOf, agentsHealth } from '../src/core/health.mjs';
import { authError } from '../src/core/dispatcher.mjs';

const cfg = loadConfig();
init();

test('the Claude stream trace sees tool calls, state-changing commands, edits, tokens once per message, and last words', () => {
  const t = claudeStreamTrace();
  const lines = [
    { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-sonnet' },
    { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push origin fix' } }] } },
    { type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/x/a.mjs' } }] } },
    { type: 'assistant', message: { id: 'm2', usage: { input_tokens: 50, cache_read_input_tokens: 1000, output_tokens: 20 }, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }, { type: 'text', text: 'PR opened.' }] } },
    { type: 'assistant', parent_tool_use_id: 'x', message: { id: 'm3', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git commit -m sub' } }] } },
  ];
  for (const l of lines) t.line(JSON.stringify(l));
  t.line('not json');
  const r = t.done();
  assert.equal(r.sessionId, 's1');
  assert.deepEqual(r.tools, { Bash: 2, Edit: 1 });
  assert.deepEqual(r.work, ['git push origin fix']); // `ls` is a read; a sub-agent's commit is not the session's own action
  assert.deepEqual(r.files, ['/x/a.mjs']);
  assert.equal(r.tokens.input, 150); // m1 counted once
  assert.equal(r.tokens.weighted, Math.round(150 + 0.1 * 1000 + 5 * 30));
  assert.equal(r.last, 'PR opened.');
  assert.equal(textTrace('a\nb\n').last, 'a / b');
});

test('a Bash write to a real file is an edited file; scratch paths, fd dups and heredoc bodies are not', () => {
  // A session that wrote two task notes with a heredoc was judged "no-op: no matching edit": only Edit/Write counted.
  const t = claudeStreamTrace();
  const bash = (command) => ({ type: 'tool_use', name: 'Bash', input: { command } });
  t.line(JSON.stringify({ type: 'assistant', message: { id: 'w1', content: [
    bash("cat > notes/team/T-15.md <<'EOF'\n# T-15\n> quoted line -> see notes/x.md\nif a > b: pass\nEOF"),
    bash('node bin/x.mjs 2>&1 | tail -5; echo ok > /dev/null; cat > /tmp/scratch.md <<EOF\nx\nEOF'),
    bash('git log --oneline | tee -a state/notes.log'),
    bash("node -e \"require('fs').writeFileSync('notes/team/T-16.md', 'x')\""),
    bash('echo x >> runs/a/b.md && ls -la > out.txt'),
  ] } }));
  assert.deepEqual(t.done().files.sort(), ['notes/team/T-15.md', 'notes/team/T-16.md', 'out.txt', 'runs/a/b.md', 'state/notes.log']);
  assert.deepEqual(shellWrites('jq . a.json | head => x; python3 - <<EOF\nopen("/tmp/y.json", "w")\nEOF'), []);
});

test('what a session did reaches the judge whole, however long its reports are', () => {
  const job = { id: 7, agent: 'builder', reason: 'todo T-1', started: '2030-01-07T09:00:00Z', ended: '2030-01-07T09:30:00Z', exit_code: 0 };
  const reports = [1, 2, 3, 4, 5].map((n) => ({ id: `run-${n}`, result: 'done', text: `report ${n} ${'x'.repeat(4000)}` }));
  const d = dossier({ job, reports, trace: { tools: { Bash: 2 }, work: ['git push origin the-fix'], files: ['src/a.mjs'], last: 'pushed the fix', tokens: { weighted: 1000 } } });
  assert.ok(d.length <= 12000 && /git push origin the-fix/.test(d) && /Its last words: pushed the fix/.test(d), d.slice(-300));
  for (const r of reports) assert.ok(d.includes(`### ${r.id} · result done\nreport`), `${r.id} is not there`);
});

test('a verdict counts only when its quotes are in the dossier and a miss names a cause', () => {
  const job = { id: 1, agent: 'triage', reason: 'new item', started: minutesAgo(20), ended: minutesAgo(10), exit_code: 0 };
  const d = dossier({ job, reports: [], trace: { tools: { Bash: 1 }, work: ['git push origin x'], files: [], last: 'pushed the fix', tokens: { weighted: 5000 } } });
  assert.match(d, /git push origin x/);
  assert.match(d, /none: the session ended without a run report/);
  const ok = parseVerdict(`sure {"outcome":"moved","worth":true,"what":"fix pushed","cause":"none","why":"","fix":"none","evidence":["git push origin x"],"confidence":0.9}`, d);
  assert.ok(ok.ok && ok.verdict.grounded);
  const made = parseVerdict('{"outcome":"moved","worth":true,"cause":"none","evidence":["merged PR #9"],"confidence":0.9}', d);
  assert.ok(made.ok && !made.verdict.grounded && /not in the dossier/.test(made.error));
  const noCause = parseVerdict('{"outcome":"noop","worth":false,"cause":"none","evidence":["pushed the fix"]}', d);
  assert.equal(noCause.verdict.grounded, false);
  assert.equal(parseVerdict('{"outcome":"great","worth":true}', d).ok, false);
  assert.equal(parseVerdict('no json', d).ok, false);
});

test('the judge grades finished sessions once, through runner.ask, and stores grounded verdicts', async () => {
  const id = Number(run("INSERT INTO jobs (agent, reason, status, created, started, ended, exit_code, tokens, trace) VALUES ('triage', 'new item', 'done', ?, ?, ?, 0, 4000, ?)",
    minutesAgo(30), minutesAgo(30), minutesAgo(10), JSON.stringify({ tools: {}, work: ['hq reply 3 --confidence 0.9'], files: [], last: 'answered Alice', tokens: { weighted: 4000 } })).lastInsertRowid);
  run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('triage', 'fresh', 'done', ?, ?, ?)", minutesAgo(3), minutesAgo(3), minutesAgo(1)); // still settling
  run("INSERT INTO jobs (agent, reason, status, created, ended) VALUES ('triage', 'gate: no work', 'idle', ?, ?)", minutesAgo(40), minutesAgo(40)); // no model ran
  assert.deepEqual(pending().map((j) => j.id), [id]);
  assert.equal(judgeDue(cfg, { ask: () => {} }), true);
  assert.equal(judgeDue(cfg, {}), false); // a runner that cannot ask
  const asked = [];
  const runner = { ask: async ({ system, input }) => { asked.push({ system, input }); return { text: '{"outcome":"moved","worth":true,"what":"answered","cause":"none","why":"","fix":"none","evidence":["answered Alice"],"confidence":0.8}' }; } };
  const r = await judgePending(cfg, runner);
  assert.equal(r.judged.length, 1);
  assert.match(asked[0].system, /outcome judge/i);
  assert.match(asked[0].input, /hq reply 3/);
  const row = get('SELECT * FROM outcomes WHERE job = ?', id);
  assert.equal(row.outcome, 'moved'); assert.equal(row.grounded, 1); assert.equal(row.tokens, 4000);
  assert.equal(pending().length, 0); // judged once
  assert.equal((await judgePending(cfg, runner)).judged.length, 0);
});

test('a judge call refused by a usage limit is not recorded, so the session is judged later', async () => {
  const id = Number(run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('triage', 'x', 'done', ?, ?, ?)", minutesAgo(50), minutesAgo(50), minutesAgo(40)).lastInsertRowid);
  await judgePending(cfg, { ask: async () => ({ error: "You've hit your weekly limit" }) });
  assert.equal(get('SELECT 1 AS x FROM outcomes WHERE job = ?', id), undefined);
  run('DELETE FROM jobs WHERE id = ?', id);
});

test('tally and changeEffect compare the same window before and after a change', () => {
  const now = Date.parse('2026-06-10T12:00:00Z');
  const at = (h) => new Date(now - h * 36e5).toISOString();
  const row = (h, outcome, tokens) => ({ started: at(h + 0.5), ended: at(h), outcome, worth: outcome === 'moved', tokens, minutes: 10 });
  const before = [row(30, 'noop', 100), row(29, 'noop', 100), row(28, 'moved', 400), row(27, 'noop', 100)];
  const after = [row(20, 'moved', 200), row(19, 'moved', 200), row(18, 'moved', 200), row(17, 'noop', 100)];
  const t = tally(before);
  assert.equal(t.movedShare, 25); assert.equal(t.perMoved, 700); assert.equal(t.notWorth, 3);
  assert.equal(changeEffect({ commit: 'a', at: at(24) }, [...before, ...after], now).verdict, 'better');
  assert.equal(changeEffect({ commit: 'a', at: at(2) }, [...before, ...after], now).verdict, 'early');
  assert.equal(changeEffect({ commit: 'a', at: at(24) }, after, now).verdict, 'thin');
});

test('effect adds up only grounded verdicts', () => {
  const e = effect(cfg);
  assert.equal(e.total.sessions, 1);
  assert.equal(e.byAgent[0].agent, 'triage');
  assert.ok(e.machine.sessions >= 1);
});

test('health: fails in a row, flow stage, and the attention list', () => {
  assert.equal(failsInRow(['failed', 'failed', 'done', 'failed']), 2);
  assert.equal(stageOf({ kind: 'reviewer' }), 'review');
  assert.equal(stageOf({ kind: 'builder', roles: ['pm'] }), 'triage');
  assert.equal(stageOf({ kind: 'builder', stage: 'release' }), 'release');
  logRun({ agent: 'triage', result: 'failed', summary: 'a', ended: minutesAgo(3) });
  logRun({ agent: 'triage', result: 'failed', summary: 'b', ended: minutesAgo(1) });
  assert.equal(agentsHealth(cfg).find((a) => a.id === 'triage').failsInRow, 2);
  kv('auth:error', JSON.stringify({ message: 'Not logged in' }));
  const kinds = attention(cfg).map((a) => a.kind);
  assert.ok(kinds.includes('failing') && kinds.includes('auth'));
  kv('auth:error', null);
});

test('authError recognises a missing or refused runner credential', () => {
  assert.equal(authError('Not logged in · Please run /login'), 'Not logged in');
  assert.equal(authError('Invalid API key · Fix external API key'), 'Invalid API key');
  assert.equal(authError('all good'), null);
});

test('evolve: a measured-worse evolve change is due for a revert once; fixes come costliest cause first, one per cause', async () => {
  const { revertsDue, openFixes } = await import('../src/core/evolve.mjs');
  const changes = [
    { commit: 'aaa', title: 'evolve: gate triage on newer items (nothing-to-do)', verdict: 'worse' },
    { commit: 'bbb', title: 'evolve: batch supervisor reviews', verdict: 'better' },
    { commit: 'ccc', title: 'docs: typo', verdict: 'worse' },
    { commit: 'ddd', title: 'evolve: old change', verdict: 'worse' },
    { commit: 'eee', title: 'evolve: revert ddd (measured worse)', verdict: 'early' },
  ];
  assert.deepEqual(revertsDue(changes).map((c) => c.commit), ['aaa']);
  assert.deepEqual(revertsDue(changes, new Set(['aaa'])), []);
  const e = { causes: [{ cause: 'ran-out' }, { cause: 'nothing-to-do' }], fixes: [
    { fix: 'gate triage', cause: 'nothing-to-do' }, { fix: 'gate triage again', cause: 'nothing-to-do' }, { fix: 'run one test file', cause: 'ran-out' }] };
  assert.deepEqual(openFixes(e).map((f) => f.fix), ['run one test file', 'gate triage']);
  assert.deepEqual(openFixes(e, ['run one test file']).map((f) => f.fix), ['gate triage']);
});

test('guard: no agent rewrites its own procedure or a reviewer\'s, even inside its writable globs', async () => {
  const { decide } = await import('../src/core/guard.mjs');
  const c = { agents: [{ id: 'evolve', kind: 'builder', writable: ['playbook/agents/**'] }, { id: 'supervisor', kind: 'reviewer' }, { id: 'triage', kind: 'builder' }] };
  const w = (p) => decide(c, 'evolve', 'Edit', { file_path: p }, '/h').allow;
  assert.equal(w('playbook/agents/triage.md'), true);
  assert.equal(w('playbook/agents/evolve.md'), false);
  assert.equal(w('playbook/agents/supervisor.md'), false);
  assert.equal(w('playbook/judge.md'), false);
  assert.equal(w('src/core/judge.mjs'), false);
});

test('short sessions are named by the job kinds behind them (reasonKinds, kindCounts, machine tinyKinds)', async () => {
  const { reasonKinds, kindCounts } = await import('../src/core/effect.mjs');
  assert.deepEqual(reasonKinds('needs-you + new ask: held #4 #5'), ['needs-you', 'new ask']);
  assert.deepEqual(reasonKinds('needs m:abc + needs t:KEY-1'), ['needs m:', 'needs t:']);
  assert.deepEqual(reasonKinds('fallback cadence (180 min) + alert 17962.1 + slot 2026-12-01 10:00'), ['cadence', 'alert', 'slot']);
  assert.equal(kindCounts([{ reason: 'needs-you' }, { reason: 'needs-you + new ask: #5' }, { reason: 'new ask: #6' }, { reason: 'alert 1' }]), 'needs-you 2, new ask 2, alert 1');
  const id = Number(run("INSERT INTO jobs (agent, reason, status, created, started, ended) VALUES ('triage', 'alert 123.4', 'done', ?, ?, ?)", minutesAgo(10), minutesAgo(10), minutesAgo(9)).lastInsertRowid);
  const e = effect(cfg);
  assert.match(e.machine.tinyKinds, /\balert \d+/);
  assert.match(effectText(e), /under 4 min \(kinds: [^)]*alert/);
  run('DELETE FROM jobs WHERE id = ?', id);
});

test('a prompt that was sent too long is named with its largest parts; the files it was built from are not what is weighed', () => {
  const long = `rules\n## Brief\n${'b'.repeat(50 * 1024)}\n## Procedure\n${'p'.repeat(4 * 1024)}`;
  const w = promptWeight([{ routine: 'developer', prompt: long }, { routine: 'scout', prompt: 'short' }]);
  assert.equal(w.length, 1);
  assert.equal(w[0].agent, 'developer');
  assert.equal(w[0].kb, 54);
  assert.match(w[0].top, /^Brief 50\.0 KB; Procedure 4\.0 KB/);
  assert.match(effectText({ ...effect(cfg), prompts: w }), /Prompt too long, developer: its 1 session\(s\) each started with a 54 KB prompt/);
});
