import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.mjs';
import { createWebServer, isLocal } from '../src/web/server.mjs';
import { init } from '../src/core/workspace.mjs';
import vm from 'node:vm';
import { run, kv } from '../src/core/store.mjs';

const cfg = loadConfig();
init();

async function serve(env) {
  const server = createWebServer(cfg, env, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test('localhost needs no password and gets a snapshot', async () => {
  const s = await serve({});
  const snap = await (await fetch(`${s.url}/api/snapshot`)).json();
  assert.equal(snap.owner, 'Owner');
  assert.ok(Array.isArray(snap.needs) && Array.isArray(snap.tasks));
  assert.equal((await fetch(`${s.url}/`)).status, 200);
  await s.close();
});

test('a proxied request (tunnel) without a configured password is refused', async () => {
  const s = await serve({});
  assert.equal((await fetch(`${s.url}/api/snapshot`, { headers: { 'cf-connecting-ip': '203.0.113.5' } })).status, 403);
  await s.close();
});

test('a proxied request needs the right Basic auth', async () => {
  const s = await serve({ HQ_WEB_PASSWORD: 'pw' });
  const h = (auth) => ({ 'x-forwarded-for': '203.0.113.5', ...(auth && { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` }) });
  assert.equal((await fetch(`${s.url}/api/snapshot`, { headers: h() })).status, 401);
  assert.equal((await fetch(`${s.url}/api/snapshot`, { headers: h('admin:nope') })).status, 401);
  assert.equal((await fetch(`${s.url}/api/snapshot`, { headers: h('admin:pw') })).status, 200);
  assert.equal((await fetch(`${s.url}/healthz`, { headers: h() })).status, 200);
  await s.close();
});

test('isLocal: loopback without proxy headers only', () => {
  assert.ok(isLocal({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }));
  assert.ok(!isLocal({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'cf-connecting-ip': '1.2.3.4' } }));
  assert.ok(!isLocal({ socket: { remoteAddress: '192.168.1.9' }, headers: {} }));
});

test('should show new tracker work with the agents when only a drafted reply needs the owner', async () => {
  run(`INSERT INTO items (ref, id, kind, source, summary, status, at) VALUES
    ('test:audit', 81, 'ask', 'tracker', 'Who can audit older payment schedules?', 'open', '2026-01-01'),
    ('test:draft', 82, 'ask', 'tracker', 'Decision on rollout timing', 'drafted', '2026-01-01')`);
  const s = await serve({});
  try {
    const response = await fetch(`${s.url}/api/snapshot`);
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.deepEqual(snapshot.needs.map((item) => item.id), [82]);
    assert.deepEqual(snapshot.agentInbox.map((item) => item.id), [81]);
  } finally {
    await s.close();
    run('DELETE FROM items WHERE ref IN (?, ?)', 'test:audit', 'test:draft');
  }
});

test('the snapshot carries what stops every start and the posts waiting for the owner; the page has the hold bar and parses', async () => {
  kv('auth:error', JSON.stringify({ at: '2026-01-01T00:00:00Z', agent: 'triage', message: 'Not logged in' }));
  run("INSERT INTO outbox (id, at, channel, text, status) VALUES ('ob1', '2026-01-01', '#stakeholders', 'Release note for Friday', 'pending')");
  const s = await serve({});
  try {
    const snap = await (await fetch(`${s.url}/api/snapshot`)).json();
    assert.equal(snap.auth.message, 'Not logged in');
    assert.deepEqual(snap.outbox.map((o) => [o.id, o.channel]), [['ob1', '#stakeholders']]);
    const html = await (await fetch(`${s.url}/`)).text();
    assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*)<\/script>/)[1]));
    for (const hook of ['id="hold"', 's.outbox', 'flash-bad', 'failed.set(']) assert.ok(html.includes(hook), hook);
  } finally {
    await s.close();
    kv('auth:error', null); run("DELETE FROM outbox WHERE id = 'ob1'");
  }
});
