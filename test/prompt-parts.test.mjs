import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forRun, runTags } from '../src/core/prompt-parts.mjs';

const body = 'Always.\n<!-- only:own PICK WORK -->\nPick the next task.\n<!-- /only -->\n<!-- only:cijam CI JAM -->\nUnblock the jam.\n<!-- /only -->\nNever push main.';

test('a run with every tag gets the whole procedure with no mark left', () => {
  assert.equal(forRun(body, null, 'p.md'), 'Always.\nPick the next task.\nUnblock the jam.\nNever push main.');
  assert.equal(forRun(body, runTags(), 'p.md'), forRun(body, null, 'p.md'));
});

test('a task session is not sent the own-run block: one line names it and its file, unmarked rules stay', () => {
  const p = forRun(body, runTags({ keyed: true, whatnow: 'CIJAM none' }), 'p.md');
  assert.ok(!p.includes('Pick the next task.') && !p.includes('Unblock the jam.'));
  assert.match(p, /\(PICK WORK: not sent, .*Text: p\.md, "only:own"\.\)/);
  assert.ok(p.startsWith('Always.') && p.endsWith('Never push main.'));
});

test('a block whose condition is unknown stays; a task file with a repair block keeps the repair text', () => {
  assert.ok(runTags({ keyed: true }).has('cijam') && runTags({ keyed: true }).has('watch') && !runTags({ keyed: true }).has('repair'));
  assert.ok(runTags({ keyed: true, taskText: '# t\n## Prod repair\n' }).has('repair'));
});

test('a Needs-you run gets the section for a kind of item only when an item may be of that kind; unknown items send every section', async () => {
  const { needTags, forRun } = await import('../src/core/prompt-parts.mjs');
  const tags = (t, n) => [...needTags(t, n)].sort().join();
  assert.equal(tags(['let an agent edit its own chat reply']), '');
  assert.equal(tags(['T-1 parked task: prove where it stands']), 'parked');
  assert.equal(tags(['fix the 909 rows on prod']), 'livechange,prodrepair');
  assert.equal(tags(['rotate the old key']), 'livechange');
  assert.equal(tags(['a', 'b'], 3), 'livechange,parked,prodrepair');
  assert.equal(tags(['(failed: boom; run it yourself)']), 'livechange,parked,prodrepair');
  const body = 'A\n<!-- only:parked PARKED TASK -->\nP\n<!-- /only -->\nZ';
  assert.equal(forRun(body, needTags(['x']), 'f.md'), 'A\n(PARKED TASK: not sent, no item of this run is a parked task. Text: f.md, "only:parked".)\nZ');
  assert.equal(forRun(body, needTags(['x'], 2), 'f.md'), 'A\nP\nZ');
});
