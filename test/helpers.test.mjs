import { HOME } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('a test file leaves nothing in the temp folder, also when a test in it fails', () => {
  const tmp = join(HOME, 'tmp'); const file = join(HOME, 'leaves.test.mjs'); mkdirSync(tmp);
  writeFileSync(file, `import ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)};
import { test } from 'node:test'; import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
test('makes a folder, then fails', () => { mkdtempSync(join(tmpdir(), 'left-')); throw new Error('on purpose'); });\n`);
  const { NODE_TEST_CONTEXT, ...env } = process.env; // with it, node --test would report to this run instead of running the file
  const r = spawnSync(process.execPath, ['--test', file], { env: { ...env, TMPDIR: tmp }, encoding: 'utf8' });
  assert.match(r.stdout, /on purpose/);
  assert.deepEqual(readdirSync(tmp), []);
});

test('a test file that uses the temp folder imports the helpers first, which give it one that goes with its process', () => {
  const files = readdirSync(import.meta.dirname).filter((f) => f.endsWith('.test.mjs')).map((f) => [f, readFileSync(join(import.meta.dirname, f), 'utf8')]);
  assert.deepEqual(files.filter(([, text]) => /\btmpdir\b/.test(text) && !/^import .*$/m.exec(text)[0].includes("'./helpers.mjs'")).map(([f]) => f), []);
});
