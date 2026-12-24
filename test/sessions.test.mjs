import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import './helpers.mjs';
import { HOME, loadConfig } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { createDispatcher } from '../src/core/dispatcher.mjs';
import { derive } from '../src/core/inbox.mjs';
import { init } from '../src/core/workspace.mjs';
import { list, detail, condenseLine, started, append, STATUSES } from '../src/core/sessions.mjs';
import { minutesAgo } from './helpers.mjs';

const cfg = loadConfig();
mkdirSync(join(HOME, 'playbook/agents'), { recursive: true });
for (const id of ['triage', 'supervisor']) writeFileSync(join(HOME, `playbook/agents/${id}.md`), `# ${id}\nprocedure`);

test('a stream-json line condenses to text and one line per tool call; sub-agent steps are skipped', () => {
  const a = condenseLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }));
  assert.deepEqual(a.map((m) => [m.kind, m.text]), [['text', 'hi'], ['tool', 'Bash · ls']]);
  assert.deepEqual(condenseLine(JSON.stringify({ type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'text', text: 'sub' }] } })), []);
  assert.ok(['in-queue', 'pending', 'in-process', 'done', 'stuck', 'failed', 'killed'].every((s) => STATUSES.includes(s)));
});

test('a job is a session from the queue on: in-queue, in-process with its prompt and task, then done', async () => {
  init();
  writeFileSync(join(HOME, 'workspace/tasks/COM-7.md'), '# COM-7 a task\nStatus: doing\n');
  sinkFor('demo').message({ id: 's1', channel: '#team', author: 'u-alice', text: '<@u-owner> look at COM-7', mentions: ['u-owner'], at: minutesAgo(2) });
  let lineSink; let end;
  const runner = {
    limitReset: () => null,
    start({ onLine }) { lineSink = onLine; return { pid: 1, done: new Promise((r) => { end = r; }), kill: () => end({ code: 143, output: '' }) }; },
  };
  const d = createDispatcher({ cfg, runner });
  derive(cfg);
  d.plan();
  assert.equal(list().find((s) => s.routine === 'triage').status, 'in-queue');
  d.start();
  const live = list().find((s) => s.routine === 'triage');
  assert.equal(live.status, 'in-process');
  assert.match(detail(live.id).prompt, /Why now/);
  lineSink(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working on COM-7' }] } }));
  assert.deepEqual(detail(live.id).messages.map((m) => m.text), ['working on COM-7']);
  assert.deepEqual(detail(live.id).tasks, ['COM-7']);
  end({ code: 0, output: 'ok' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(['done', 'stuck'].includes(detail(live.id).status));
});

test('a session is linked to the tasks of its reason and the ones it names itself, never the backlog its prompt or a tool result lists', () => {
  init();
  for (const k of ['COM-21', 'COM-22', 'COM-23', 'COM-24']) writeFileSync(join(HOME, `workspace/tasks/${k}.md`), `# ${k} a task\nStatus: doing\n`);
  const id = started({ job: 9021, agent: 'triage', reason: 'todo COM-21', prompt: 'brief:\n- COM-22 [Backlog] other work\n- COM-23 [Backlog] more' });
  append(id, JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'open tasks: COM-22, COM-23' }] } }));
  append(id, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'COM-21 needs COM-24 first' }] } }));
  assert.deepEqual(detail(id).tasks.sort(), ['COM-21', 'COM-24']);
});
