import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { derive, openItems, item } from '../src/core/inbox.mjs';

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
