// Fills a demo workspace so the board shows every view on first run: the demo adapter's chat / issues / alerts / mail,
// task files, agent runs over the last day, a queue, a claim, a redo item and lessons. Idempotent.
import { writeFileSync, existsSync } from 'node:fs';
import { ws, init, logRun, lesson, redoAdd, redoItems } from './workspace.mjs';
import { derive, setStatus, openItems } from './inbox.mjs';
import { claim, sourceOk } from './board.mjs';
import { get, run, upsert } from './store.mjs';

const TASKS = {
  'DEMO-12': ['Billing page shows the old plan after upgrade', 'doing', 'developer', 'Fix the cache key, add an HTTP test, open the PR', '', ['root cause: plan cached per session, not per account (log line + repro)']],
  'DEMO-14': ['Export to CSV drops the last row', 'review', 'chen', 'Review the PR; the supervisor re-checks the test', '', ['PR opened with a failing-first test, CI green']],
  'DEMO-15': ['Safari: pay button does nothing', 'todo', 'triage', 'Reproduce on Safari 17 and assign', '', []],
  'DEMO-9': ['Rotate the staging database password', 'blocked', 'owner', 'Owner approves the maintenance window', 'needs the owner: touches shared staging', []],
  'DEMO-7': ['Add rate limit to the public search API', 'done', 'bao', '', '', ['released, 429s observed at the limit in staging', 'load test: p95 unchanged']],
};

export async function seedDemo(cfg, adapters) {
  init();
  for (const a of adapters) sourceOk(a.id, await a.sync());
  derive(cfg);
  const now = Date.now();
  const at = (minAgo) => new Date(now - minAgo * 60e3);
  for (const [key, [title, status, owner, next, stuck, done]] of Object.entries(TASKS)) {
    const file = ws('tasks', `${key}.md`);
    if (existsSync(file)) continue;
    const lines = done.map((d, i) => `- ${at(90 * (i + 1)).toISOString().slice(0, 16).replace('T', ' ')} ${d}`);
    writeFileSync(file, `# ${key} ${title}\nstatus: ${status}\nowner: ${owner}\nlink: https://tracker.example.com/${key}\nnext: ${next}\nstuck: ${stuck}\n\n## Done\n${lines.join('\n')}\n`);
  }
  if (!get('SELECT 1 FROM runs LIMIT 1')) {
    const runs = [
      ['triage', 'done', 400, 'Answered 2 asks, filed DEMO-15 from a Safari bug report, routed alert API-311 to devops'],
      ['developer', 'done', 330, 'DEMO-7 released; rate limit verified in staging (429 at 60 req/min)'],
      ['supervisor', 'done', 300, 'Graded 2 runs: 1 pass, 1 miss (DEMO-14 PR body had no evidence line) -> redo R-1'],
      ['developer', 'partial', 180, 'DEMO-12: root cause found (plan cached per session); fix in progress'],
      ['triage', 'idle', 120, 'No new asks since the last run'],
      ['scout', 'done', 90, 'Read 4 changelogs; 1 proposal: cache sync cursors per source (workspace/proposals/)'],
      ['triage', 'done', 25, 'Drafted a reply to Alice about the billing fix (confidence 0.7, kept as draft for the owner)'],
    ];
    for (const [agent, result, minAgo, summary] of runs) {
      logRun({ agent, result, summary, started: at(minAgo + 12).toISOString(), ended: at(minAgo).toISOString(), body: `${summary}\n\nEvidence: see the linked task.\nNext: continue on the next run.` });
    }
  }
  if (!get('SELECT 1 FROM jobs LIMIT 1')) {
    run("INSERT INTO jobs (agent, reason, status, created, started, not_before) VALUES ('developer', 'cadence every 120 min', 'running', ?, ?, ?)", at(8).toISOString(), at(7).toISOString(), at(8).toISOString());
    run("INSERT INTO jobs (agent, reason, status, created, not_before) VALUES ('supervisor', '3 run(s) to review', 'queued', ?, ?)", at(3).toISOString(), at(3).toISOString());
  }
  seedEffect(now);
  claim('DEMO-12', 'developer', { what: 'fixing the plan cache', hours: 3 });
  if (!redoItems().length) redoAdd('developer', 'DEMO-14: the PR body needs one evidence line per check (test name + CI run link).');
  if (!existsSync(ws('lessons.md')) || !/supervisor/.test((await import('node:fs')).readFileSync(ws('lessons.md'), 'utf8'))) {
    lesson('PR body without evidence passed review twice -> the supervisor now fails any PR body with no "Evidence:" line', 'supervisor');
    lesson('two sessions edited the same task -> `hq claim` before any work; a held claim refuses the second', 'manager');
  }
  // One drafted reply, so the board shows how a low-confidence answer waits for the owner.
  const ask = openItems().find((i) => i.kind === 'ask' && /billing/i.test(i.summary));
  if (ask && !ask.draft) setStatus(ask.id, 'drafted', { draft: 'Yes: the fix is in review (DEMO-12) and goes out with today\'s 16:00 release if CI stays green.', confidence: 0.7 });
}

// A week of judged sessions, so the Effectiveness view has something to show. Deterministic (no Math.random): the same demo
// every time. Each: [agent, daysAgo, hour, minutes, tokensK, outcome, worth, cause, what, why, fix].
const SESSIONS = [
  ['triage', 6, 9, 6, 180, 'moved', true, 'none', 'Answered Alice on the billing plan with the release time', '', 'none'],
  ['developer', 6, 11, 38, 1450, 'moved', true, 'none', 'PR opened for DEMO-7 with a failing-first test', '', 'none'],
  ['supervisor', 6, 13, 9, 260, 'moved', true, 'none', 'Graded 2 runs, sent DEMO-14 back for evidence', '', 'none'],
  ['triage', 6, 16, 3, 90, 'noop', false, 'nothing-to-do', 'nothing', 'Woke on a bot message that needed no answer', 'Skip items whose author is a bot in the mention rule'],
  ['developer', 5, 10, 52, 2100, 'partial', true, 'waits-on-system', 'Branch pushed for DEMO-12; CI still red on an unrelated flaky test', 'CI flake held the PR', 'Quarantine the flaky e2e test so unrelated PRs are not blocked'],
  ['scout', 5, 14, 22, 640, 'moved', true, 'none', 'One proposal: cache sync cursors per source', '', 'none'],
  ['triage', 5, 15, 4, 110, 'noop', false, 'nothing-to-do', 'nothing', 'Re-read the same alert already routed an hour before', 'Give triage a gate: start only when an item is newer than its last run'],
  ['developer', 4, 9, 41, 1700, 'moved', true, 'none', 'DEMO-7 released; 429s observed at the limit in staging', '', 'none'],
  ['supervisor', 4, 12, 7, 210, 'moved', true, 'none', 'Graded 3 runs, 1 lesson recorded', '', 'none'],
  ['manager', 4, 16, 18, 520, 'noop', false, 'nothing-to-do', 'nothing', 'Re-routed nothing: every task had an owner and progress', 'Run the manager only when a task has had no Done line for 24 h'],
  ['triage', 3, 10, 5, 140, 'moved', true, 'none', 'Filed DEMO-15 from a Safari bug report with steps', '', 'none'],
  ['developer', 3, 13, 60, 2600, 'partial', false, 'ran-out', 'Diagnosis of DEMO-12 saved in the task file', 'Killed at the 60 min limit while re-running the whole test suite', 'Run only the affected test file before the full suite'],
  ['supervisor', 3, 20, 8, 240, 'moved', true, 'none', 'Graded 2 runs: 1 pass, 1 miss to redo', '', 'none'],
  ['triage', 2, 9, 4, 120, 'moved', true, 'none', 'Routed alert API-311 to devops with the first failing release', '', 'none'],
  ['developer', 2, 11, 35, 1300, 'moved', true, 'none', 'DEMO-14 PR opened with test and CI link', '', 'none'],
  ['developer', 2, 15, 28, 1100, 'noop', false, 'rework', 'nothing', 'Re-verified DEMO-7 which was already released and checked', 'Mark a released task done so the developer gate stops picking it'],
  ['scout', 2, 14, 25, 700, 'noop', false, 'wrong-target', 'nothing', 'Researched a framework the team does not use', 'List the team stack in the scout prompt and skip other stacks'],
  ['supervisor', 2, 20, 6, 200, 'moved', true, 'none', 'Graded 2 runs, both pass', '', 'none'],
  ['triage', 1, 10, 6, 160, 'moved', true, 'none', 'Drafted a reply to Alice (kept as draft at 0.7 confidence)', '', 'none'],
  ['developer', 1, 11, 44, 1800, 'partial', true, 'waits-on-human', 'DEMO-12 fix ready; waits on the owner to approve the cache change', 'The owner has not answered the approval ask', 'Post the approval ask with a default and a deadline instead of waiting'],
  ['supervisor', 1, 13, 9, 250, 'moved', true, 'none', 'Graded 3 runs, sent R-1 back to the developer', '', 'none'],
  ['manager', 1, 16, 12, 380, 'moved', true, 'none', 'Moved DEMO-9 to the owner with what was tried', '', 'none'],
  ['triage', 0, 9, 3, 100, 'noop', false, 'nothing-to-do', 'nothing', 'No new asks since the last run', 'Give triage a gate: start only when an item is newer than its last run'],
  ['developer', 0, 10, 36, 1500, 'moved', true, 'none', 'DEMO-12 cache fix merged with an HTTP test', '', 'none'],
];

function seedEffect(now) {
  if (get('SELECT 1 FROM outcomes LIMIT 1')) return;
  const day = 24 * 36e5;
  for (const [agent, daysAgo, hour, minutes, k, outcome, worth, cause, what, why, fix] of SESSIONS) {
    const start = new Date(now - daysAgo * day); start.setHours(hour, 7, 0, 0);
    if (start.getTime() > now - (minutes + 10) * 60e3) start.setTime(now - (minutes + 10) * 60e3);
    const end = new Date(start.getTime() + minutes * 60e3);
    const tokens = k * 1000;
    const trace = { sessionId: null, model: 'demo', tools: { Bash: 6, Read: 9, Edit: outcome === 'moved' ? 3 : 0 }, work: outcome === 'moved' ? [`hq log --agent ${agent} --result done`] : [], files: [], last: what, tokens: { weighted: tokens }, costUsd: null, turns: null };
    const r = run("INSERT INTO jobs (agent, reason, status, created, started, ended, not_before, exit_code, tokens, trace) VALUES (?, ?, 'done', ?, ?, ?, ?, 0, ?, ?)",
      agent, agent === 'supervisor' ? 'runs to review' : agent === 'triage' ? 'new inbox item(s) for pm' : 'cadence', start.toISOString(), start.toISOString(), end.toISOString(), start.toISOString(), tokens, JSON.stringify(trace));
    // The same session as a row the board lists: prompt, status, a short conversation.
    const sid = `s${Number(r.lastInsertRowid)}-${start.getTime()}`;
    const st = outcome === 'harm' ? 'failed' : outcome === 'moved' ? 'done' : outcome === 'partial' ? 'stuck' : 'done';
    upsert('sessions', { id: sid, routine: agent, status: st, reason: agent === 'triage' ? 'new inbox item(s) for pm' : 'cadence', prompt: `## This run\n- Agent: \`${agent}\`\n- Why now: demo\n\n---\n\n(the agent's procedure and the brief)`, job_id: Number(r.lastInsertRowid), summary: what, result: st === 'done' ? 'done' : st === 'stuck' ? 'partial' : 'failed', created_at: start.toISOString(), started_at: start.toISOString(), ended_at: end.toISOString(), updated_at: end.toISOString() }, 'id');
    [['assistant', 'tool', 'Bash · hq brief'], ['assistant', 'text', what], ['assistant', 'tool', `Bash · hq log --agent ${agent} --result ${st === 'done' ? 'done' : 'partial'}`]].forEach(([role, kind, text], i) => upsert('session_messages', { session_id: sid, idx: i, role, kind, text, at: end.toISOString() }, 'session_id,idx'));
    for (const key of ['DEMO-12', 'DEMO-14', 'DEMO-15'].filter((_, i) => (Number(r.lastInsertRowid) + i) % 2 === 0)) upsert('session_tasks', { session_id: sid, task_key: key }, 'session_id,task_key');
    upsert('outcomes', {
      job: Number(r.lastInsertRowid), agent, started: start.toISOString(), ended: end.toISOString(), minutes, tokens, reason: 'demo',
      outcome, worth: worth ? 1 : 0, what, cause, why, fix, evidence: JSON.stringify([`Its last words: ${what}`]), confidence: 0.8, grounded: 1, judge: 'demo', at: end.toISOString(),
    }, 'job');
  }
}
