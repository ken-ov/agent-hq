import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REGISTRY, loadAdapters } from '../src/adapters/index.mjs';
import { defineAdapter } from '../src/adapters/base.mjs';
import { RUNNERS } from '../src/runners/index.mjs';
import { DEFAULTS } from '../src/core/config.mjs';
import { all } from '../src/core/store.mjs';

test('every registered adapter honours the contract', () => {
  for (const [id, a] of Object.entries(REGISTRY)) {
    assert.equal(a.id, id);
    assert.ok(['chat', 'tracker', 'mail', 'alerts'].includes(a.kind), id);
    assert.equal(typeof a.create, 'function');
    assert.ok(Array.isArray(a.env));
  }
});

test('defineAdapter rejects a bad spec', () => {
  assert.throws(() => defineAdapter({ id: 'X', kind: 'chat', create() {} }), /kebab-case/);
  assert.throws(() => defineAdapter({ id: 'x', kind: 'fax', create() {} }), /kind/);
});

test('an enabled adapter without its secret is skipped with the reason, not a crash', () => {
  const { ready, skipped } = loadAdapters({ ...DEFAULTS, adapters: { slack: { enabled: true }, nope: { enabled: true }, demo: { enabled: true } } }, {});
  assert.deepEqual(ready.map((a) => a.id), ['demo']);
  assert.match(skipped.find((s) => s.id === 'slack').reason, /SLACK_TOKEN/);
  assert.match(skipped.find((s) => s.id === 'nope').reason, /unknown adapter/);
});

test('every runner has an id and create()', () => {
  for (const r of Object.values(RUNNERS)) assert.equal(typeof r.create, 'function');
  assert.ok(RUNNERS['claude-code'].limitReset('Claude usage limit reached. Your limit will reset at 5pm') instanceof Date);
  const weekly = RUNNERS['claude-code'].limitReset("You've hit your weekly limit · resets 9am (Asia/Saigon)");
  assert.ok(weekly instanceof Date && weekly > new Date() && weekly.getHours() === 9);
  assert.equal(RUNNERS['claude-code'].limitReset('all good'), null);
  const dated = RUNNERS['claude-code'].limitReset("You've hit your weekly limit · resets Dec 9 at 9am (Asia/Saigon)");
  assert.ok(dated.getMonth() === 11 && dated.getDate() === 9 && dated.getHours() === 9, 'the dated reset is that day, not one hour from now');
});

test('slack: messages, threads and mentions are normalized (mocked API)', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    const body = {
      '/api/auth.test': { ok: true, url: 'https://team.slack.example/' },
      '/api/users.list': { ok: true, members: [{ id: 'U1', name: 'al', profile: { real_name: 'Al' } }] },
      '/api/conversations.history': { ok: true, messages: [{ ts: '1700000000.000100', user: 'U1', text: 'hi <@U9>', reply_count: 1, latest_reply: '1700000001.000100' }] },
      '/api/conversations.replies': { ok: true, messages: [{ ts: '1700000000.000100', user: 'U1', text: 'hi <@U9>' }, { ts: '1700000001.000100', thread_ts: '1700000000.000100', user: 'U9', text: 'yo' }] },
    }[u.pathname];
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const { ready } = loadAdapters({ ...DEFAULTS, adapters: { slack: { enabled: true, channels: ['C0123456'] } } }, { SLACK_TOKEN: 'test' });
    await ready[0].sync();
  } finally { globalThis.fetch = realFetch; }
  const rows = all("SELECT id, thread, author, mentions FROM messages WHERE source = 'slack' ORDER BY id");
  assert.deepEqual(rows.map((r) => [r.id, r.thread, r.author, r.mentions]), [
    ['C0123456:1700000000.000100', 'C0123456:1700000000.000100', 'U1', 'U9'],
    ['C0123456:1700000001.000100', 'C0123456:1700000000.000100', 'U9', ''],
  ]);
  assert.ok(calls.includes('/api/conversations.replies'));
});

test('slack: edit changes one message by its id, formatted like a post (mocked API)', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push([String(url), JSON.parse(init.body)]); return new Response(JSON.stringify({ ok: true, channel: 'C0123456', ts: '1700000000.000100' })); };
  try {
    const { ready } = loadAdapters({ ...DEFAULTS, adapters: { slack: { enabled: true } } }, { SLACK_TOKEN: 'test' });
    assert.deepEqual(await ready[0].edit({ id: 'C0123456:1700000000.000100', text: 'fixed' }), { id: 'C0123456:1700000000.000100' });
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(calls, [['https://slack.com/api/chat.update', { channel: 'C0123456', ts: '1700000000.000100', text: 'fixed', parse: 'none' }]]);
});

test('sentry: an issue keeps its userCount as users (an older store gains the column on open)', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify([
    { shortId: 'WEB-1', title: 'TypeError', level: 'error', permalink: 'https://sentry.example/1', firstSeen: 'a', lastSeen: 'b', count: '12', userCount: 7 },
  ]), { status: 200 });
  try {
    const { ready } = loadAdapters({ ...DEFAULTS, adapters: { sentry: { enabled: true, org: 'acme', projects: ['web'] } } }, { SENTRY_TOKEN: 'test' });
    await ready[0].sync();
  } finally { globalThis.fetch = realFetch; }
  const [row] = all("SELECT id, count, users FROM alerts WHERE source = 'sentry'");
  assert.deepEqual([row.id, row.count, row.users], ['WEB-1', 12, 7]);
});

test('claude-code runner: an agent with effort (the overseers) passes --effort; one without passes none', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const bin = join(mkdtempSync(join(tmpdir(), 'hq-fake-claude-')), 'claude');
  writeFileSync(bin, '#!/bin/sh\necho "ARGS $*"\n'); chmodSync(bin, 0o755);
  const argsOf = async (agent) => { const lines = []; const s = RUNNERS['claude-code'].create({ bin }).start({ agent, prompt: 'x', env: {}, cwd: tmpdir(), onLine: (l) => lines.push(l) }); await s.done; return lines.find((l) => l.startsWith('ARGS')) ?? ''; };
  assert.match(await argsOf({ id: 'supervisor', model: 'sonnet', effort: 'xhigh' }), /--model sonnet --effort xhigh /);
  assert.doesNotMatch(await argsOf({ id: 'developer', model: 'sonnet' }), /--effort/);
});

test('claude-code runner: a builder runs subagents in the foreground (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1); other agents keep background tasks', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const bin = join(mkdtempSync(join(tmpdir(), 'hq-fake-claude-')), 'claude');
  writeFileSync(bin, '#!/bin/sh\necho "BG ${CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:-unset}"\n'); chmodSync(bin, 0o755);
  const bgOf = async (agent) => { const lines = []; const s = RUNNERS['claude-code'].create({ bin }).start({ agent, prompt: 'x', env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '' }, cwd: tmpdir(), onLine: (l) => lines.push(l) }); await s.done; return lines.find((l) => l.startsWith('BG')) ?? ''; };
  assert.equal(await bgOf({ id: 'developer', kind: 'builder', model: 'sonnet' }), 'BG 1');
  assert.equal(await bgOf({ id: 'assistant', kind: 'assistant', model: 'sonnet' }), 'BG unset');
});

test('claude-code runner: compactWindow and cache5m set the token env; an agent without them keeps the defaults', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const bin = join(mkdtempSync(join(tmpdir(), 'hq-fake-claude-')), 'claude');
  writeFileSync(bin, '#!/bin/sh\necho "ENV ${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-unset} ${FORCE_PROMPT_CACHING_5M:-unset}"\n'); chmodSync(bin, 0o755);
  const envOf = async (agent) => { const lines = []; const s = RUNNERS['claude-code'].create({ bin }).start({ agent, prompt: 'x', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '', FORCE_PROMPT_CACHING_5M: '' }, cwd: tmpdir(), onLine: (l) => lines.push(l) }); await s.done; return lines.find((l) => l.startsWith('ENV')) ?? ''; };
  assert.equal(await envOf({ id: 'auditor', model: 'opus', compactWindow: 200000, cache5m: true }), 'ENV 200000 1');
  assert.equal(await envOf({ id: 'developer', kind: 'builder', model: 'sonnet' }), 'ENV unset unset');
});

test('claude-code runner: an agent with browser: true starts with --chrome; one without does not', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const bin = join(mkdtempSync(join(tmpdir(), 'hq-fake-claude-')), 'claude');
  writeFileSync(bin, '#!/bin/sh\necho "ARGS $*"\n'); chmodSync(bin, 0o755);
  const argsOf = async (agent) => { const lines = []; const s = RUNNERS['claude-code'].create({ bin }).start({ agent, prompt: 'x', env: {}, cwd: tmpdir(), onLine: (l) => lines.push(l) }); await s.done; return lines.find((l) => l.startsWith('ARGS')) ?? ''; };
  assert.match(await argsOf({ id: 'developer', model: 'sonnet', browser: true }), / --chrome /);
  assert.doesNotMatch(await argsOf({ id: 'assistant', model: 'sonnet' }), /--chrome/);
});
