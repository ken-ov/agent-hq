import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { loadConfig } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { derive, item } from '../src/core/inbox.mjs';
import { reply, post } from '../src/core/gates.mjs';
import { init, ws } from '../src/core/workspace.mjs';

const cfg = loadConfig();
const sent = [];
const chat = { id: 'demo', post: async (m) => { sent.push(m); return { id: `out-${sent.length}` }; } };

test('setup', () => {
  init();
  sinkFor('demo').message({ id: 'q1', channel: '#team', author: 'u-alice', text: '<@u-owner> ship today?', mentions: ['u-owner'], at: minutesAgo(5) });
  sinkFor('demo').message({ id: 'q2', channel: '#private', author: 'u-alice', text: '<@u-owner> secret?', mentions: ['u-owner'], at: minutesAgo(5) });
  derive(cfg);
});

test('low confidence becomes a draft, nothing is sent', async () => {
  const r = await reply(cfg, [chat], 'ask:demo:q1', 'maybe', { confidence: 0.5 });
  assert.equal(r.sent, false);
  assert.equal(item('ask:demo:q1').status, 'drafted');
  assert.equal(sent.length, 0);
});

test('a channel outside allowedChannels becomes a draft', async () => {
  const r = await reply(cfg, [chat], 'ask:demo:q2', 'yes', { confidence: 0.99 });
  assert.equal(r.sent, false);
  assert.match(r.why.join(), /not in reply.allowedChannels/);
});

test('high confidence in an allowed channel is sent in the thread and closes the item', async () => {
  const r = await reply(cfg, [chat], 'ask:demo:q1', 'Yes <@u-alice>', { confidence: 0.9 });
  assert.equal(r.sent, true);
  assert.equal(sent[0].thread, 'q1');
  assert.equal(item('ask:demo:q1').status, 'done');
});

test('unknown tags are refused', async () => {
  await assert.rejects(post(cfg, [chat], { channel: '#team', text: 'hi <@u-stranger>' }), /unknown tag/);
});

test('a key is sent once per day', async () => {
  await post(cfg, [chat], { channel: '#team', text: 'reminder', key: 'r1' });
  await assert.rejects(post(cfg, [chat], { channel: '#team', text: 'reminder', key: 'r1' }), /already sent today/);
});

test('STOP blocks every send', async () => {
  writeFileSync(ws('STOP'), '');
  await assert.rejects(post(cfg, [chat], { channel: '#team', text: 'x' }), /STOP/);
  rmSync(ws('STOP'));
});

test('while slack-review-required is set, an agent thread reply or reminder is refused and the owner still posts', async () => {
  const flag = ws('state', 'slack-review-required');
  writeFileSync(flag, '');
  const before = sent.length;
  process.env.HQ_AGENT = 'assistant';
  try {
    await assert.rejects(post(cfg, [chat], { channel: '#team', thread: 'q1', text: 'done' }), (e) => e.code === 'review');
    await assert.rejects(post(cfg, [chat], { channel: '#team', key: 'remind:T-1', text: 'ping' }), (e) => e.code === 'review');
    cfg.reply.alertChannels = ['#team'];
    const a = await post(cfg, [chat], { channel: '#team', thread: 'alert1', text: 'No task: recovered.' });
    assert.equal(a.sent, true, 'an alert verdict is not held');
    delete cfg.reply.alertChannels;
    delete process.env.HQ_AGENT;
    const r = await post(cfg, [chat], { channel: '#team', thread: 'q1', text: 'owner reply' });
    assert.equal(r.sent, true);
    assert.equal(sent.length, before + 2);
  } finally {
    delete process.env.HQ_AGENT;
    rmSync(flag, { force: true });
  }
});

test('a release-schedule post is queued for the owner, never sent; the owner sends it with sendQueued', async () => {
  const { outbox, sendQueued } = await import('../src/core/gates.mjs');
  const before = sent.length;
  const ch = cfg.reply.allowedChannels[0];
  const q = await post(cfg, [chat], { channel: ch, text: 'Fri Dec 11 train (2 PM): 12 tickets.', key: 'release:2026-12-11', source: 'demo' });
  assert.equal(q.queued, true);
  assert.equal(sent.length, before);
  const again = await post(cfg, [chat], { channel: ch, text: 'Fri Dec 11 train (2 PM): 12 tickets.', key: 'release:2026-12-11', source: 'demo' });
  assert.equal(again.id, q.id);
  assert.equal(outbox().filter((e) => e.id === q.id).length, 1);
  process.env.HQ_AGENT = 'release-train';
  await assert.rejects(sendQueued(cfg, [chat], q.id), /only the owner/);
  delete process.env.HQ_AGENT;
  const r = await sendQueued(cfg, [chat], q.id);
  assert.equal(r.sent, true);
  assert.equal(sent.length, before + 1);
  assert.equal(outbox().some((e) => e.id === q.id), false);
});
