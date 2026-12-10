import { HOME } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { init } from '../src/core/workspace.mjs';
import { sources } from '../src/core/board.mjs';
import { attention } from '../src/core/health.mjs';
import { stdioServers, brokenNpxDir, answered, probeMcp } from '../src/core/mcp-health.mjs';

const cfg = loadConfig();
init();

test('mcp: only stdio servers are probed; a missing module in an npx cache names that cache dir; only an initialize answer counts', () => {
  const c = { mcpServers: { a: { type: 'stdio', command: 'npx', args: ['-y', 'a'], env: { K: '1' } }, b: { command: 'uvx', args: ['b'] }, web: { type: 'http', url: 'https://x' } } };
  assert.deepEqual(stdioServers(c).map((s) => s.name), ['a', 'b']);
  assert.deepEqual(stdioServers({}), []);
  assert.equal(brokenNpxDir("Error: Cannot find module 'fast-uri'\nRequire stack:\n- /Users/x/.npm/_npx/6f03c58b6490908e/node_modules/ajv/dist/runtime/uri.js"), '/Users/x/.npm/_npx/6f03c58b6490908e');
  assert.equal(brokenNpxDir("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/Users/x/.npm/_npx/eea2bd7412d4593b/node_modules/a/dist/index.mjs'"), '/Users/x/.npm/_npx/eea2bd7412d4593b');
  assert.equal(brokenNpxDir('Error: API_KEY is not set'), null);
  assert.ok(answered('{"result":{"protocolVersion":"2024-11-05"},"jsonrpc":"2.0","id":1}\n'));
  assert.ok(!answered('{"jsonrpc":"2.0","id":1,"error":{"code":-32600}}') && !answered(''));
});

test('mcp: a broken npx cache is moved aside and the server answers on the retry; a dead server is a failing source on the attention list', async () => {
  const dir = join(HOME, 'npm/.npm/_npx/abc123');
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  const fake = join(HOME, 'fake-mcp.mjs');
  writeFileSync(fake, [
    "import { existsSync } from 'node:fs';",
    'const dir = process.argv[2];',
    "if (existsSync(dir)) { console.error(`Error: Cannot find module 'fast-uri'\\nRequire stack:\\n- ${dir}/node_modules/ajv/dist/runtime/uri.js`); process.exit(1); }",
    "process.stdin.on('data', () => { process.stdout.write(JSON.stringify({ result: {}, jsonrpc: '2.0', id: 1 }) + '\\n'); process.exit(0); });",
  ].join('\n'));
  const file = join(HOME, 'claude.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [fake, dir] }, dead: { command: process.execPath, args: ['-e', 'process.exit(3)'] } } }));
  const r = await probeMcp({ file });
  assert.deepEqual(r.map((x) => [x.name, x.ok, x.repaired ?? null]), [['fake', true, dir], ['dead', false, null]]);
  assert.ok(!existsSync(dir) && readdirSync(join(HOME, 'npm/.npm/_npx')).some((f) => f.startsWith('abc123.broken-')), 'the broken cache dir is kept aside');
  const src = Object.fromEntries(sources().map((s) => [s.id, s]));
  assert.equal(src['mcp:fake'].fails, 0);
  assert.equal(src['mcp:dead'].fails, 1);
  const att = attention(cfg).filter((a) => a.kind === 'source').map((a) => a.text);
  assert.ok(att.some((t) => t.startsWith('mcp:dead: 1 failed start(s)')) && !att.some((t) => t.startsWith('mcp:fake')), JSON.stringify(att));
});

test('mcp: the dispatcher probes hourly, only with the Claude Code runner', () => {
  const src = readFileSync(new URL('../src/core/dispatcher.mjs', import.meta.url), 'utf8');
  assert.match(src, /cfg\.runner\.type === 'claude-code' && Date\.now\(\) - Date\.parse\(kv\('mcp:last'\)[^\n]*MCP_EVERY_MIN/);
});
