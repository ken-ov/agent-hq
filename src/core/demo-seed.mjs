// Fills a demo workspace so the board shows every view on first run: the demo adapter's chat / issues / alerts / mail,
// task files, agent runs over the last day, a queue, a claim, a redo item and lessons. Idempotent.
import { writeFileSync, existsSync } from 'node:fs';
import { ws, init, logRun, lesson, redoAdd, redoItems } from './workspace.mjs';
import { derive, setStatus, openItems } from './inbox.mjs';
import { claim, sourceOk } from './board.mjs';
import { get, run } from './store.mjs';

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
