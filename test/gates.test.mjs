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

test('an agent cannot close an item whose answer is still a draft (FN 2026-12-11: the asker got nothing)', async () => {
  const { setStatus } = await import('../src/core/inbox.mjs');
  process.env.HQ_AGENT = 'assistant';
  try { assert.throws(() => setStatus('ask:demo:q2', 'done', { note: 'K-1 tracks it' }), /still a draft/); } finally { delete process.env.HQ_AGENT; }
  assert.equal(item('ask:demo:q2').status, 'drafted');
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

test('while slack-review-required is set, an agent thread reply and reminder are refused, never drafted for the owner, and the owner still posts', async () => {
  const flag = ws('state', 'slack-review-required');
  writeFileSync(flag, '');
  const before = sent.length;
  process.env.HQ_AGENT = 'assistant';
  try {
    await assert.rejects(post(cfg, [chat], { channel: '#team', thread: 'q1', text: 'done' }), (e) => e.code === 'review');
    await assert.rejects(post(cfg, [chat], { channel: '#team', thread: 'q1', key: 'remind:T-1', text: 'ping again' }), (e) => e.code === 'review');
    await assert.rejects(post(cfg, [chat], { channel: '#team', key: 'remind:T-1', text: 'ping' }), (e) => e.code === 'review');
    cfg.reply.alertChannels = ['#team'];
    const a = await post(cfg, [chat], { channel: '#team', thread: 'alert1', text: 'No task: recovered.' });
    assert.equal(a.sent, true, 'an alert verdict is not held');
    delete cfg.reply.alertChannels;
    cfg.reply.directChannels = ['#team'];
    const d = await post(cfg, [chat], { channel: '#team', thread: 'q2', text: 'on RC now' });
    assert.equal(d.sent, true, 'a reply in a reply.directChannels channel goes out at once, not held (FN 2026-12-11)');
    delete cfg.reply.directChannels;
    delete process.env.HQ_AGENT;
    const r = await post(cfg, [chat], { channel: '#team', thread: 'q1', text: 'owner reply' });
    assert.equal(r.sent, true);
    assert.equal(sent.length, before + 3, 'alert verdict, direct-channel reply, owner reply');
  } finally {
    delete process.env.HQ_AGENT;
    rmSync(flag, { force: true });
  }
});

test('nothing is drafted for the owner to send: a release-train post is refused, an agent is refused in an owner-only channel (FN 2026-12-23)', async () => {
  const g = await import('../src/core/gates.mjs');
  for (const f of ['outbox', 'sendQueued', 'outboxLink', 'releaseRefusal']) assert.equal(g[f], undefined, f);
  const ch = cfg.reply.allowedChannels[0];
  const before = sent.length;
  await assert.rejects(post(cfg, [chat], { channel: ch, text: 'Fri Dec 11 train (2 PM): 12 tickets.', key: 'release:2026-12-11', source: 'demo' }), (e) => e.code === 'release-only');
  await assert.rejects(post(cfg, [chat], { channel: ch, text: 'Fri Dec 11 train: TASK-1 not merged yet.', key: 'cutoff:TASK-1', train: '2026-12-11', source: 'demo' }), (e) => e.code === 'release-only');
  cfg.reply.ownerOnlyChannels = [ch];
  process.env.HQ_AGENT = 'assistant';
  try {
    await assert.rejects(post(cfg, [chat], { channel: ch, text: 'Two answers still block the plan.' }), (e) => e.code === 'owner');
    assert.equal(sent.length, before);
    delete process.env.HQ_AGENT;
    assert.equal((await post(cfg, [chat], { channel: ch, text: 'Weekly update.' })).sent, true, 'the owner posts there');
  } finally { delete process.env.HQ_AGENT; delete cfg.reply.ownerOnlyChannels; }
  assert.equal(g.workdayBefore('2026-12-08'), '2026-12-07');
});

test('two posts with one key at the same moment: one is sent, the other is refused; a failed send frees the key', async () => {
  const out = [];
  const slow = { id: 'demo', post: async (m) => { await new Promise((r) => setTimeout(r, 5)); out.push(m); return { id: `o-${out.length}` }; } };
  const both = await Promise.allSettled([1, 2].map(() => post(cfg, [slow], { channel: '#team', text: 'standup in 5', key: 'remind:standup' })));
  assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.match(both.find((r) => r.status === 'rejected').reason.message, /already sent today/);
  assert.equal(out.length, 1);
  const down = { id: 'demo', post: async () => { throw new Error('chat is down'); } };
  await assert.rejects(post(cfg, [down], { channel: '#team', text: 'retro at 4', key: 'remind:retro' }), /chat is down/);
  assert.equal((await post(cfg, [slow], { channel: '#team', text: 'retro at 4', key: 'remind:retro' })).sent, true);
});

test('an agent ticket nudge (remind:<TICKET> or doneaudit:) goes out at most once every 2 days; the owner and other keys are not held', async () => {
  const { run: sql } = await import('../src/core/store.mjs');
  const out = [];
  const c = { id: 'demo', post: async (m) => { out.push(m); return { id: `n-${out.length}` }; } };
  process.env.HQ_AGENT = 'issue-hunter';
  try {
    assert.equal((await post(cfg, [c], { channel: '#team', key: 'remind:T-77', text: 'T-77 is stuck' })).sent, true);
    await assert.rejects(post(cfg, [c], { channel: '#team', key: 'doneaudit:T-78', text: 'T-78 has no note' }), (e) => e.code === 'throttled' && /every 2 days/.test(e.message));
    assert.equal((await post(cfg, [c], { channel: '#team', key: 'announce:T-79', text: 'new task T-79' })).sent, true, 'a task announcement is not a nudge');
    sql("UPDATE sent SET at = ? WHERE key LIKE '%remind:T-77'", new Date(Date.now() - 2 * 86400000 - 1000).toISOString());
    assert.equal((await post(cfg, [c], { channel: '#team', key: 'doneaudit:T-78', text: 'T-78 has no note' })).sent, true, 'two days later it goes out');
  } finally { delete process.env.HQ_AGENT; }
  assert.equal((await post(cfg, [c], { channel: '#team', key: 'remind:T-80', text: 'owner nudge' })).sent, true, 'the owner is never held');
});

test('review digest: a merged or closed PR is not listed for review; a ping left with no open PR is carried with no line (FN 2026-12-21)', async () => {
  const { composeDigest } = await import('../src/core/gates.mjs');
  const rows = [{ id: 'm1', key: 'review:T-1', text: 'https://github.com/acme/api/pull/1 adds a field' },
    { id: 'm2', key: 'review:T-2', text: 'https://github.com/acme/api/pull/2 (main) and https://github.com/acme/api/pull/3 (rc): fix' }];
  const live = new Map([['https://github.com/acme/api/pull/1', 'MERGED'], ['https://github.com/acme/api/pull/2', 'CLOSED'], ['https://github.com/acme/api/pull/3', 'OPEN']]);
  const d = composeDigest(rows, 1900, null, live);
  assert.deepEqual(d.ids, ['m1', 'm2']);
  assert.match(d.text, /^\*PRs for review \(1\)\*/);
  assert.doesNotMatch(d.text, /pull\/1\b|pull\/2\b/);
  assert.match(composeDigest(rows, 1900, null).text, /\(2\)/);
});

test('unfinished: a PR written as repo#N or owner/repo#N counts as a PR; prose with no reference does not (FN 2026-12-21)', async () => {
  const { unfinished } = await import('../src/core/workspace.mjs');
  const t = (done) => ({ stage: 'doing', done: [done] });
  assert.equal(unfinished(t('opened api#12, CI green')), false);
  assert.equal(unfinished(t('opened acme/api#12')), false);
  assert.equal(unfinished(t('https://github.com/acme/api/pull/12')), false);
  assert.equal(unfinished(t('started the branch, step 3 of 5')), true);
});

test('edit: an agent corrects only a message it sent itself, through the same gates as a post', async () => {
  const { edit } = await import('../src/core/gates.mjs');
  const edits = [];
  let n = 0;
  const c = { id: 'demo', post: async () => ({ id: `C1:${++n}` }), edit: async (m) => { edits.push(m); return { id: m.id }; } };
  const flag = ws('state', 'slack-review-required');
  try {
    process.env.HQ_AGENT = 'triage';
    const mine = (await post(cfg, [c], { channel: '#team', text: 'live on staging' })).id;
    const threaded = (await post(cfg, [c], { channel: '#team', thread: 'q9', text: 'fixed' })).id;
    sinkFor('demo').message({ id: 'q3', channel: '#team', author: 'u-alice', text: '<@u-owner> which build?', mentions: ['u-owner'], at: minutesAgo(5) });
    derive(cfg);
    const replied = (await reply(cfg, [c], 'ask:demo:q3', 'build 7', { confidence: 0.9 })).id;

    assert.deepEqual(await edit(cfg, [c], mine, 'live on production'), { edited: true, id: mine });
    assert.deepEqual(edits, [{ id: mine, text: 'live on production' }]);
    assert.equal((await edit(cfg, [c], replied, 'build 8')).edited, true, 'an hq reply is recorded too');
    assert.equal((await edit(cfg, [c], mine, 'x', { dryRun: true })).edited, false);

    await assert.rejects(edit(cfg, [c], 'C1:999', 'x'), (e) => e.code === 'not-own');
    await assert.rejects(edit(cfg, [c], undefined, 'x'), (e) => e.code === 'not-own');
    await assert.rejects(edit(cfg, [c], mine, '  '), /empty/);
    await assert.rejects(edit(cfg, [c], mine, 'hi <@u-stranger>'), /unknown tag/);
    await assert.rejects(edit(cfg, [{ id: 'demo', post: c.post }], mine, 'x'), /no enabled adapter can edit/);
    writeFileSync(ws('STOP'), '');
    await assert.rejects(edit(cfg, [c], mine, 'x'), /STOP/);
    rmSync(ws('STOP'));
    writeFileSync(flag, '');
    await assert.rejects(edit(cfg, [c], threaded, 'x'), (e) => e.code === 'review', 'a held thread reply is not rewritten either');
    rmSync(flag);
    cfg.reply.ownerOnlyChannels = ['#team'];
    await assert.rejects(edit(cfg, [c], mine, 'x'), (e) => e.code === 'owner');
    delete cfg.reply.ownerOnlyChannels;
    cfg.reply.allowedChannels = [];
    await assert.rejects(edit(cfg, [c], mine, 'x'), /not in reply.allowedChannels/);
    cfg.reply.allowedChannels = ['#team'];

    process.env.HQ_AGENT = 'supervisor';
    await assert.rejects(edit(cfg, [c], mine, 'x'), (e) => e.code === 'not-own');
    assert.equal(edits.length, 2, 'no refused edit reached the chat');
    delete process.env.HQ_AGENT;
    assert.equal((await edit(cfg, [c], mine, 'owner fix')).edited, true, 'the owner may correct any message hq sent');
    const owners = (await post(cfg, [c], { channel: '#team', text: 'from the owner' })).id;
    process.env.HQ_AGENT = 'triage';
    await assert.rejects(edit(cfg, [c], owners, 'x'), (e) => e.code === 'not-own');
  } finally {
    delete process.env.HQ_AGENT;
    cfg.reply.allowedChannels = ['#team'];
    delete cfg.reply.ownerOnlyChannels;
    rmSync(flag, { force: true });
    rmSync(ws('STOP'), { force: true });
  }
});
