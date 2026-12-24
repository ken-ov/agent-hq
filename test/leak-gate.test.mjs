// The leak gate at push time: `npm install` turns on .githooks/pre-push, which refuses a push that would publish a leak. Run for real,
// a clone of a bare remote and `git push --dry-run`: what counts is what the push would send, not what the working tree shows.
import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const DIR = mkdtempSync(join(tmpdir(), 'leak-gate-'));
const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join(''); // joined here, so this file has no leak of its own
// The env of a plain shell: no GIT_* or npm_* of the command that runs the tests, and nobody's git config.
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(git|npm)_/i.test(k))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@example.com',
  npm_config_userconfig: '/dev/null', npm_config_cache: join(DIR, 'npm-cache') };
const sh = (cwd, cmd, ...args) => { const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' }); return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` }; };
const must = (cwd, cmd, ...args) => { const r = sh(cwd, cmd, ...args); assert.ok(r.ok, `${cmd} ${args.join(' ')}: ${r.out}`); return r.out.trim(); };
const install = (cwd) => must(cwd, 'npm', 'install', '--offline', '--no-audit', '--no-fund', '--no-update-notifier');
const copy = (to, ...paths) => { mkdirSync(to, { recursive: true }); for (const p of paths) cpSync(join(ROOT, p), join(to, p), { recursive: true }); };

test('after npm install a push that would publish a leak is refused, one without passes', () => {
  const remote = join(DIR, 'remote.git'); const seed = join(DIR, 'seed'); const work = join(DIR, 'work');
  copy(seed, 'package.json', 'scripts', '.githooks');
  must(DIR, 'git', 'init', '-q', '--bare', '-b', 'main', remote); must(seed, 'git', 'init', '-q', '-b', 'main');
  must(seed, 'git', 'add', '-A'); must(seed, 'git', 'commit', '-q', '-m', 'chore: start'); must(seed, 'git', 'push', '-q', remote, 'main');
  must(DIR, 'git', 'clone', '-q', remote, work); install(work);
  const commit = (message, text) => { writeFileSync(join(work, 'note.md'), `${text}\n`); must(work, 'git', 'add', 'note.md'); must(work, 'git', 'commit', '-q', '--allow-empty', '-m', message); };
  const push = (...refs) => sh(work, 'git', 'push', '--dry-run', 'origin', ...refs);

  commit('docs: a note', 'nothing private, ask help@mail.example.com');
  assert.ok(push('main').ok, push('main').out);

  // The next commit removes the key: the working tree and the tip are clean, and the push would still publish it.
  commit('docs: the setup', `key ${KEY}`); commit('docs: no key', 'nothing private');
  assert.ok(sh(work, 'npm', 'run', 'check:leaks').ok, 'the working tree is clean');
  const leaked = must(work, 'git', 'rev-parse', '--short=7', 'HEAD~1');
  for (const refs of ['main', 'main:a-new-branch']) {
    const { ok, out } = push(refs);
    assert.ok(!ok, `the push of ${refs} went through:\n${out}`);
    assert.match(out, new RegExp(`${leaked}:note\\.md:1 {2}AWS access key`), 'it names the commit, the file and the line');
    assert.match(out, /^push refused: the leak check did not pass/m);
  }
  must(work, 'git', 'reset', '-q', '--hard', 'HEAD~2');

  must(work, 'git', 'commit', '-q', '--allow-empty', '-m', `chore: rotate ${KEY}`);
  assert.match(push('main').out, /message:1 {2}AWS access key[^]*push refused/, 'a commit message is published too');
  must(work, 'git', 'reset', '-q', '--hard', 'HEAD~1');

  writeFileSync(join(work, 'café.md'), `${KEY}\n`);
  assert.ok(push('main').ok, 'a file nobody committed is not sent, so it holds nothing');
  assert.match(sh(work, 'npm', 'run', 'check:leaks').out, /café\.md:1 {2}AWS access key/, 'the check by hand and in CI reads it, whatever its name');
  assert.ok(push(':main').ok, 'a deleted branch sends nothing');

  rmSync(join(work, 'scripts/check-leaks.mjs'));
  assert.match(push('main').out, /^push refused: the leak check did not pass/m, 'a check that cannot run refuses');
});

test('npm install sets core.hooksPath in a checkout of this repo only, and keeps hooks that are already set', () => {
  const hooks = (cwd) => sh(cwd, 'git', 'config', 'core.hooksPath').out.trim();
  // What the package ships, unpacked with no git around it, then inside another project's repo.
  const outer = join(DIR, 'outer'); const inner = join(outer, 'vendor/agent-hq');
  copy(inner, 'package.json', 'scripts'); install(inner);
  must(outer, 'git', 'init', '-q'); install(inner);
  assert.equal(hooks(outer), '');

  const own = join(DIR, 'own'); copy(own, 'package.json', 'scripts', '.githooks'); must(own, 'git', 'init', '-q');
  install(own); assert.equal(hooks(own), '.githooks');
  symlinkSync(own, join(DIR, 'link')); must(own, 'git', 'config', 'core.hooksPath', join(DIR, 'link/.githooks'));
  assert.doesNotMatch(must(own, 'npm', 'run', 'prepare'), /is off/, 'the same folder by a full path that goes through a link');
  must(own, 'git', 'config', 'core.hooksPath', 'my-hooks');
  assert.match(must(own, 'npm', 'run', 'prepare'), /leak check before a push is off.*my-hooks/);
  assert.equal(hooks(own), 'my-hooks');
});
