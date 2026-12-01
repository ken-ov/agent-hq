import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { parseTask, init, ws, tasks, taskDone, logRun, redoAdd, redoItems, redoClose } from '../src/core/workspace.mjs';
import { get } from '../src/core/store.mjs';

test('parseTask reads the header, fields and Done lines', () => {
  const t = parseTask('K-1.md', '# K-1 Fix it\nstatus: Doing\nowner: dev\nnext: ship\nstuck:\n\n## Done\n- 2026-01-01 10:00 found the cause\n');
  assert.equal(t.key, 'K-1');
  assert.equal(t.title, 'Fix it');
  assert.equal(t.stage, 'doing');
  assert.equal(t.owner, 'dev');
  assert.equal(t.stuck, '');
  assert.deepEqual(t.done, ['2026-01-01 10:00 found the cause']);
});

test('an unknown status falls back to todo', () => {
  assert.equal(parseTask('x.md', '# X t\nstatus: weird\n').stage, 'todo');
});

test('taskDone prepends a line under Done', () => {
  init();
  writeFileSync(ws('tasks', 'K-2.md'), '# K-2 T\nstatus: doing\n');
  taskDone('K-2', 'first');
  taskDone('K-2', 'second');
  assert.match(tasks().find((t) => t.key === 'K-2').done[0], /second$/);
});

test('logRun writes a file and a row, and refuses a long report', () => {
  const r = logRun({ agent: 'triage', result: 'done', summary: 'did it', body: 'evidence' });
  assert.ok(get('SELECT 1 FROM runs WHERE id = ?', r.id));
  assert.throws(() => logRun({ agent: 'triage', result: 'done', body: Array(31).fill('x').join('\n') }), /30/);
  assert.throws(() => logRun({ agent: 'triage', result: 'great' }), /result must be/);
});

test('redo items get increasing ids', () => {
  assert.equal(redoAdd('triage', 'a'), 'R-1');
  assert.equal(redoAdd('triage', 'b'), 'R-2');
  assert.deepEqual(redoItems().map((r) => [r.id, r.to, r.status]), [['R-1', 'triage', 'open'], ['R-2', 'triage', 'open']]);
});

test('redoClose closes one item', () => {
  redoClose('R-1');
  assert.deepEqual(redoItems().map((r) => r.status), ['done', 'open']);
  assert.throws(() => redoClose('R-99'), /no redo item/);
});
