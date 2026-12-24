import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { derive, openItems, item, setStatus } from '../src/core/inbox.mjs';

const cfg = loadConfig();
const s = sinkFor('demo');
const refs = () => openItems().map((i) => i.ref).sort();

test('a tag of the owner opens an ask; the owner replying in the thread resolves it', () => {
  s.message({ id: 'a1', channel: '#team', author: 'u-alice', text: '<@u-owner> can you look?', mentions: ['u-owner'], at: minutesAgo(30) });
  derive(cfg);
  assert.ok(refs().includes('ask:demo:a1'));
  assert.equal(item('ask:demo:a1').channel, '#team');
  s.message({ id: 'a1r', channel: '#team', thread: 'a1', author: 'u-owner', text: 'yes', at: minutesAgo(10) });
  const r = derive(cfg);
  assert.ok(!refs().includes('ask:demo:a1'));
  assert.ok(r.resolved >= 1);
});

test('a closing word ("thanks") is not an ask', () => {
  s.message({ id: 'a2', channel: '#team', author: 'u-alice', text: '<@u-owner> thanks!', mentions: ['u-owner'], at: minutesAgo(5) });
  derive(cfg);
  assert.ok(!refs().includes('ask:demo:a2'));
});

test('a teammate bug report with no answer needs a task', () => {
  s.message({ id: 'b1', channel: '#team', author: 'u-alice', text: 'Login is broken on mobile', at: minutesAgo(20) });
  derive(cfg);
  assert.ok(refs().includes('bug:demo:b1'));
  s.message({ id: 'b1r', channel: '#team', thread: 'b1', author: 'u-alice', text: 'filed K-9', at: minutesAgo(1) });
  derive(cfg);
  assert.ok(!refs().includes('bug:demo:b1'));
});

test('a comment on the owner\'s issue opens an item until the owner answers', () => {
  s.issue({ key: 'K-1', title: 'Thing', stateType: 'started', assignee: 'u-owner', createdAt: minutesAgo(100), updatedAt: minutesAgo(5) });
  s.comment({ id: 'c1', issueKey: 'K-1', author: 'u-alice', body: 'status?', at: minutesAgo(5) });
  derive(cfg);
  assert.ok(refs().includes('comment:demo:c1'));
  s.comment({ id: 'c2', issueKey: 'K-1', author: 'u-owner', body: 'today', at: minutesAgo(1) });
  derive(cfg);
  assert.ok(!refs().includes('comment:demo:c1'));
});

test('open alerts and person mail open items; no-reply mail does not', () => {
  s.alert({ id: 'E-1', title: 'boom', status: 'open', lastSeen: minutesAgo(1) });
  s.message({ kind: 'mail', id: 'm1', author: 'pat@example.com', text: 'question', unread: true, at: minutesAgo(3) });
  s.message({ kind: 'mail', id: 'm2', author: 'no-reply@example.com', text: 'newsletter', unread: true, at: minutesAgo(3) });
  derive(cfg);
  assert.ok(refs().includes('alert:demo:E-1'));
  assert.ok(refs().includes('mail:demo:m1'));
  assert.ok(!refs().includes('mail:demo:m2'));
  s.alert({ id: 'E-1', title: 'boom', status: 'resolved' });
  derive(cfg);
  assert.ok(!refs().includes('alert:demo:E-1'));
});

test('mail from a listed test environment (adapters.gmail.testSenders) opens no item', () => {
  s.message({ kind: 'mail', id: 't1', author: 'App <accounts@app-test.example.com>', text: 'Verify your email', unread: true, at: minutesAgo(3) });
  s.message({ kind: 'mail', id: 't2', author: 'pat@example.com', text: 'question', unread: true, at: minutesAgo(3) });
  derive({ ...cfg, adapters: { ...cfg.adapters, gmail: { testSenders: ['app-test.example.com'] } } });
  assert.ok(!refs().includes('mail:demo:t1'));
  assert.ok(refs().includes('mail:demo:t2'));
});

test('a finished task whose thread was promised news opens an owed item until the thread is told', () => {
  const say = (id, author, text, ago, thread, channel = '#team') => s.message({ id, channel, thread, author, text, at: minutesAgo(ago) });
  const issue = (key, stateType, assignee = 'u-owner') => s.issue({ key, title: key, state: stateType, stateType, assignee, createdAt: minutesAgo(500), updatedAt: minutesAgo(1) });
  const owed = () => openItems().filter((i) => i.kind === 'owed').map((i) => i.summary.split(' ')[0]).sort();
  for (const k of ['K-61', 'K-62', 'K-63', 'K-64']) issue(k, 'started', k === 'K-63' ? 'u-alice' : 'u-owner');
  issue('K-65', 'completed');
  say('o1', 'u-alice', 'can staging send mail?', 90); say('o1r', 'u-owner', "Not yet, K-61 adds it. I'll let you know when it is set", 80, 'o1'); say('o1t', 'u-owner', 'ok', 70, 'o1');
  say('o2', 'u-owner', 'Today: still working on K-62', 90);
  say('o3', 'u-alice', 'how is it?', 90); say('o3r', 'u-owner', 'K-63 is in progress', 80, 'o3');
  say('o4', 'u-alice', 'how is it?', 90, undefined, 'dm-alice'); say('o4r', 'u-owner', "K-64: I'll let you know", 80, 'o4', 'dm-alice');
  say('o5', 'u-alice', 'and this?', 90); say('o5r', 'u-owner', "K-65 was done last week, I'll ping you about the rest", 80, 'o5');
  derive(cfg);
  assert.deepEqual(owed(), []);
  for (const k of ['K-61', 'K-62', 'K-63', 'K-64']) issue(k, 'completed', k === 'K-63' ? 'u-alice' : 'u-owner');
  derive(cfg); derive(cfg);
  assert.deepEqual(owed(), ['K-61']);
  const it = openItems().find((i) => i.kind === 'owed');
  assert.equal(it.thread, 'o1');
  process.env.HQ_AGENT = 'triage';
  try { assert.throws(() => setStatus(it.ref, 'done', { note: 'noted' }), /not told yet/); } finally { delete process.env.HQ_AGENT; }
  say('o1d', 'u-owner', 'Staging sends mail now, try again', 0, 'o1');
  derive(cfg);
  assert.deepEqual(owed(), []);
});
