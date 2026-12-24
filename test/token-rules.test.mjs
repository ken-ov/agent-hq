import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { GUARD_SETTINGS, TOOLS, guardSettings, toolArgs } from '../src/runners/claude-code.mjs';
import { BATCH_NOTICE } from '../src/core/token-rules.mjs';

test('a session starts with the listed built-in tools; the config replaces the list or keeps every tool', () => {
  assert.deepEqual(toolArgs(undefined), ['--tools', TOOLS.join(',')]);
  for (const t of ['Bash', 'Read', 'Edit', 'Write', 'Agent', 'Skill', 'ToolSearch']) assert.ok(TOOLS.includes(t), t);
  assert.deepEqual(toolArgs(['Bash', 'Read']), ['--tools', 'Bash,Read']);
  assert.deepEqual(toolArgs(false), []);
});

test('the settings drop bundled and synced skill listings and keep the guard', () => {
  const s = JSON.parse(GUARD_SETTINGS);
  assert.equal(s.disableBundledSkills, true);
  assert.equal(s.syncClaudeAiSkills, false);
  assert.match(s.hooks.PreToolUse[0].hooks[0].command, /guard\.mjs/);
  assert.deepEqual(Object.keys(s).sort(), ['disableBundledSkills', 'hooks', 'syncClaudeAiSkills']);
});

test('skills named in the config are listed by name only; no skill is switched off and the guard stays', () => {
  const s = JSON.parse(guardSettings(['caveman', 'to-issues']));
  assert.deepEqual(s.skillOverrides, { caveman: 'name-only', 'to-issues': 'name-only' });
  assert.match(s.hooks.PreToolUse[0].hooks[0].command, /guard\.mjs/);
  assert.equal(guardSettings(), GUARD_SETTINGS);
  assert.equal(guardSettings([]), GUARD_SETTINGS);
});

test('the SubagentStart hook hands the batching rule to a subagent as valid JSON', () => {
  const cmd = JSON.parse(GUARD_SETTINGS).hooks.SubagentStart[0].hooks[0].command;
  const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.equal(out.hookSpecificOutput.additionalContext, BATCH_NOTICE);
  assert.ok(BATCH_NOTICE.length < 10000 && !BATCH_NOTICE.includes("'"));
});
