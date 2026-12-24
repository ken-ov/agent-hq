import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASH_WINDOW_MS, OVERRIDE, STALE_MS, blockers, commitPlan, handle, held } from '../src/core/commit-guard.mjs';

const HOOK = fileURLToPath(new URL('../src/core/commit-guard.mjs', import.meta.url));

test('commitPlan follows cd, names git add paths, sees -a and the override, ignores the message text', () => {
  const p = commitPlan('cd /r && git add a.txt sub/ && git commit -m "x; y && z"', '/', '/r');
  assert.deepEqual([p.commits, p.all, p.paths], [true, false, ['a.txt', 'sub']]);
  assert.equal(commitPlan('git commit -am "m"', '/r', '/r').all, true);
  assert.equal(commitPlan('git -C /elsewhere commit -a', '/r', '/r').commits, false);
  assert.equal(commitPlan(`${OVERRIDE} git commit -m m`, '/r', '/r').override, true);
});

test('a stale entry no longer blocks', () => {
  assert.equal(blockers({ f: { x: { at: new Date(Date.now() - STALE_MS - 1000).toISOString() } } }, ['f'], 'y', Date.now()).length, 0);
  assert.equal(blockers({ f: { x: { at: new Date().toISOString() } } }, ['f'], 'y', Date.now()).length, 1);
});

test('one session may not commit another live session\'s uncommitted edits; its own, the override and after SessionEnd it may', () => {
  const R = realpathSync(mkdtempSync(join(tmpdir(), 'cg-')));
  const sh = (c) => execSync(c, { cwd: R, stdio: 'pipe' }).toString();
  sh('git init -q && git config user.email t@x && git config user.name t && printf a > a.txt && printf b > b.txt && git add -A && git commit -qm init');
  const hook = (input) => spawnSync(process.execPath, [HOOK, R], { input: JSON.stringify({ cwd: R, ...input }), encoding: 'utf8', env: { ...process.env, HQ_SESSION_ID: undefined } });
  const bash = (sid, command, id) => {
    const pre = hook({ hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Bash', tool_use_id: id, tool_input: { command } });
    if (pre.status === 2) return pre;
    sh(command); hook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_use_id: id, tool_input: { command } });
    return pre;
  };
  try {
    writeFileSync(join(R, 'a.txt'), 'A by one');
    hook({ hook_event_name: 'PostToolUse', session_id: 'one', tool_name: 'Edit', tool_input: { file_path: join(R, 'a.txt') } });
    bash('two', "printf 'B by two' > b.txt", 't1');
    const r1 = bash('two', 'git add -A && git commit -qm two', 't2');
    assert.equal(r1.status, 2);
    assert.match(r1.stderr, /a\.txt: edited by session one/);
    assert.deepEqual(held(R, 'two'), ['a.txt']); // what a commit-everything script must leave out
    assert.deepEqual(held(R), ['a.txt', 'b.txt']);
    assert.equal(bash('two', 'git add b.txt && git commit -qm two', 't3').status, 0);
    const led = JSON.parse(readFileSync(join(R, '.git/commit-guard.json'), 'utf8'));
    assert.equal(led['b.txt'], undefined);
    assert.ok(led['a.txt'].one);
    assert.equal(bash('two', `${OVERRIDE} git commit -qam shared`, 't4').status, 0);
    sh("printf 'again' > a.txt");
    hook({ hook_event_name: 'PostToolUse', session_id: 'one', tool_name: 'Write', tool_input: { file_path: join(R, 'a.txt') } });
    hook({ hook_event_name: 'SessionEnd', session_id: 'one' });
    assert.equal(bash('two', 'git commit -qam after-end', 't5').status, 0);
  } finally { rmSync(R, { recursive: true, force: true }); }
});

test('a Bash over BASH_WINDOW_MS, or a change another session recorded inside the window, is not attributed to the Bash', () => {
  const R = realpathSync(mkdtempSync(join(tmpdir(), 'cg-')));
  const sh = (c) => execSync(c, { cwd: R, stdio: 'pipe' }).toString();
  try {
    sh('git init -q && git config user.email t@x && git config user.name t && printf b > b.txt && git add -A && git commit -qm init');
    const t0 = Date.parse('2026-12-09T10:00:00Z');
    const B = (sid, id, ev, now) => handle(R, { hook_event_name: ev, session_id: sid, tool_name: 'Bash', tool_use_id: id, cwd: R, tool_input: { command: 'true' } }, now);
    B('long', 'w1', 'PreToolUse', t0); sh("printf 'w1' > b.txt"); B('long', 'w1', 'PostToolUse', t0 + BASH_WINDOW_MS + 1);
    B('x', 'w2', 'PreToolUse', t0); sh("printf 'w2' > b.txt");
    handle(R, { hook_event_name: 'PostToolUse', session_id: 'y', tool_name: 'Edit', cwd: R, tool_input: { file_path: join(R, 'b.txt') } }, t0 + 1000);
    B('x', 'w2', 'PostToolUse', t0 + 2000);
    const lw = JSON.parse(readFileSync(join(R, '.git/commit-guard.json'), 'utf8'))['b.txt'];
    assert.deepEqual(Object.keys(lw), ['y']);
  } finally { rmSync(R, { recursive: true, force: true }); }
});

test('a file another session staged stops the commit, also past the override; unstaged, or with the all-override, it goes through', async () => {
  const { OVERRIDE_ALL, foreignStaged } = await import('../src/core/commit-guard.mjs');
  assert.deepEqual(foreignStaged({ paths: ['sub'] }, ['sub/x', 'mine', 'state/s.json', 'other'], { mine: { two: {} }, other: { one: {} } }, 'two', [/^state\//]), ['other']);
  const R = realpathSync(mkdtempSync(join(tmpdir(), 'cg-')));
  const sh = (c) => execSync(c, { cwd: R, stdio: 'pipe' }).toString();
  const hook = (input) => spawnSync(process.execPath, [HOOK, R], { input: JSON.stringify({ cwd: R, ...input }), encoding: 'utf8', env: { ...process.env, HQ_SESSION_ID: undefined } });
  const bash = (sid, command, id) => {
    const pre = hook({ hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Bash', tool_use_id: id, tool_input: { command } });
    if (pre.status === 2) return pre;
    sh(command); hook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_use_id: id, tool_input: { command } });
    return pre;
  };
  try {
    sh('git init -q && git config user.email t@x && git config user.name t && printf a > a.txt && git add -A && git commit -qm init');
    sh('printf c > c.txt && printf d > d.txt && git add c.txt'); // staged outside any hook: no session owns c.txt
    hook({ hook_event_name: 'PostToolUse', session_id: 'two', tool_name: 'Edit', tool_input: { file_path: join(R, 'd.txt') } });
    const f1 = bash('two', `git add d.txt && ${OVERRIDE} git commit -qm mine`, 'f1');
    assert.equal(f1.status, 2);
    assert.match(f1.stderr, /git restore --staged c\.txt/);
    assert.doesNotMatch(f1.stderr, /d\.txt/);
    sh('git restore --staged c.txt');
    assert.equal(bash('two', 'git add d.txt && git commit -qm mine', 'f2').status, 0);
    assert.equal(sh('git log -1 --name-only --format=').trim(), 'd.txt');
    sh('git add c.txt');
    assert.equal(bash('two', `${OVERRIDE_ALL} git commit -qm asked`, 'f3').status, 0);
    assert.equal(sh('git log -1 --name-only --format=').trim(), 'c.txt');
  } finally { rmSync(R, { recursive: true, force: true }); }
});
