import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GUARD_SETTINGS } from '../src/runners/claude-code.mjs';

const HOOK = fileURLToPath(new URL('../src/core/after-compact.mjs', import.meta.url));
const run = (env, input) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('an agent session gets the batching rules back after a compaction', () => {
  const r = run({ HQ_AGENT: 'builder' }, JSON.stringify({ source: 'compact' }));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /parallel tool calls in one message/);
});

test('a fresh start, a session that is not an agent and a broken input print nothing and never fail', () => {
  for (const r of [run({ HQ_AGENT: 'builder' }, JSON.stringify({ source: 'startup' })), run({}, JSON.stringify({ source: 'compact' })), run({ HQ_AGENT: 'builder' }, 'not json')]) {
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

test('the runner passes the hook for compaction starts only, next to the guard', () => {
  const { hooks } = JSON.parse(GUARD_SETTINGS);
  assert.equal(hooks.SessionStart.length, 1);
  assert.equal(hooks.SessionStart[0].matcher, 'compact');
  assert.match(hooks.SessionStart[0].hooks[0].command, /after-compact\.mjs/);
  assert.match(hooks.PreToolUse[0].hooks[0].command, /guard\.mjs/);
});
