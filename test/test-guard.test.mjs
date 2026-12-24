import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePs, testTrees, overLimit, check, isTestProcess } from '../src/core/test-guard.mjs';

const w = 'node /r/node_modules/jest-worker/build/workers/processChild.js';
const jest = 'node --experimental-vm-modules /r/node_modules/jest/bin/jest.js --maxWorkers=4';
const table = (rows) => parsePs(rows.map(([pid, ppid, mb, command]) => `${pid} ${ppid} ${mb * 1024} ${command}`).join('\n'));
const big = table([[62394, 1, 102, 'claude --resume x npx jest next build'], [87643, 62394, 2, "/bin/zsh -c eval 'npx jest --maxWorkers=4'"], [87885, 87643, 34, 'npm exec jest --maxWorkers=4'],
  [87923, 87885, 43, jest], ...[1742, 1696, 1806, 1955].map((mb, i) => [87991 + i, 87923, mb, w])]);

test('a jest run over the limit: the tree hangs from the jest parent, and no claude, shell or npm process is in it', () => {
  const over = overLimit(big);
  assert.equal(over.tree.root.pid, 87923);
  assert.deepEqual(over.tree.pids, [87923, 87991, 87992, 87993, 87994]);
  assert.equal(testTrees(big).length, 1);
  assert.equal(isTestProcess('claude -p run npx jest'), false);
});

test('one ordinary npm test run with 2 workers is left alone; a next build beside two jest runs is counted with them', () => {
  assert.equal(overLimit(table([[100, 1, 40, 'npm test'], [102, 100, 300, 'node /r/node_modules/.bin/jest ./tests'], [103, 102, 1500, w], [104, 102, 1500, w]])), null);
  const mixed = table([[1, 0, 10, 'bash ./shards.sh'], [10, 1, 39, 'node /r/node_modules/.bin/jest --shard=1/2'], [11, 10, 2100, w], [20, 1, 39, 'node /r/node_modules/.bin/jest --shard=2/2'], [21, 20, 1900, w],
    [30, 1, 76, 'node /c/node_modules/.bin/next build'], [31, 30, 2297, 'node /c/node_modules/next/dist/compiled/jest-worker/processChild.js']]);
  assert.equal(overLimit(mixed).tree.root.pid, 30);
});

test('the check signals the whole tree, logs the session and command and no other env value, then SIGKILLs a tree that stayed', () => {
  const sent = []; const lines = []; const signalled = new Set();
  const run = (cmd, args) => (args.includes('-axo') ? big.map((r) => `${r.pid} ${r.ppid} ${r.rss} ${r.command}`).join('\n') : args.includes('-Eww') ? 'node x SECRET=abc CLAUDE_CODE_SESSION_ID=9d3aa611-cd3c HOME=/h' : 'p87923\nn/r\n');
  const once = () => check((m) => lines.push(m), { run, kill: (pid, sig) => sent.push(`${sig}:${pid}`), signalled });
  once(); once();
  assert.equal(sent.join(), ['SIGTERM', 'SIGKILL'].flatMap((s) => [87923, 87991, 87992, 87993, 87994].map((p) => `${s}:${p}`)).join());
  assert.match(lines[0], /session 9d3aa611-cd3c/);
  assert.match(lines[0], /jest\.js --maxWorkers=4/);
  assert.doesNotMatch(lines[0], /SECRET/);
});
