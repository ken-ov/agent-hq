#!/usr/bin/env node
// Turns on the hooks of .githooks (the leak check before a push) in a git checkout of this repo. `npm install` runs it (package.json
// `prepare`) and so does setup.sh. Anywhere else (an unpacked tarball, a copy inside another repo, no git) it changes nothing, hooks that
// are already set stay, and it never fails an install.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = realpathSync(join(import.meta.dirname, '..'));
const real = (path) => { try { return realpathSync(path); } catch { return path; } };
const git = (...args) => { try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };

const top = git('rev-parse', '--show-toplevel');
if (top && real(top) === ROOT && existsSync(join(ROOT, '.githooks/pre-push'))) {
  if (!git('config', 'core.hooksPath')) git('config', 'core.hooksPath', '.githooks');
  const set = git('config', '--type=path', 'core.hooksPath');
  if (!set || real(resolve(ROOT, set)) !== join(ROOT, '.githooks')) console.log(`note: the leak check before a push is off (core.hooksPath is ${set || 'not set'}). Call .githooks/pre-push from your own pre-push hook.`);
}
