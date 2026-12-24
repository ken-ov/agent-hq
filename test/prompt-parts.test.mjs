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
