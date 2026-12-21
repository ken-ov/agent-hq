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

test('while slack-review-required is set, an agent thread reply and its reminder queue for the owner, a thread reminder is refused, and the owner still posts', async () => {
  const flag = ws('state', 'slack-review-required');
  writeFileSync(flag, '');
  const before = sent.length;
  process.env.HQ_AGENT = 'assistant';
  try {
    const tq = await post(cfg, [chat], { channel: '#team', thread: 'q1', text: 'done' });
    assert.equal(tq.queued, true, 'a held thread answer waits in the outbox for the owner (FN 2026-12-11), never refused and lost');
    await assert.rejects(post(cfg, [chat], { channel: '#team', thread: 'q1', key: 'remind:T-1', text: 'ping again' }), (e) => e.code === 'review');
    const rq = await post(cfg, [chat], { channel: '#team', key: 'remind:T-1', text: 'ping' });
    assert.equal(rq.queued, true, 'a held top-level reminder waits in the outbox for the owner');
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

test('a release-schedule post is queued for the owner, never sent; the owner sends it with sendQueued', async () => {
  const { outbox, sendQueued } = await import('../src/core/gates.mjs');
  process.env.HQ_TODAY = '2026-12-10'; // the working day before the Fri Dec 11 train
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
  delete process.env.HQ_TODAY;
});

test('the release train posts only its announcement, top-level, the working day before the train (FN 2026-12-09)', async () => {
  const { releaseRefusal, workdayBefore } = await import('../src/core/gates.mjs');
  const ch = cfg.reply.allowedChannels[0];
  process.env.HQ_TODAY = '2026-12-10';
  try {
    await assert.rejects(post(cfg, [chat], { channel: ch, text: 'Fri Dec 11 train: TASK-1 not merged yet.', key: 'cutoff:TASK-1', train: '2026-12-11', source: 'demo' }), /only post is the announcement/);
    await assert.rejects(post(cfg, [chat], { channel: ch, thread: 't1', text: 'Fri Dec 11 train: update.', key: 'release:2026-12-11', source: 'demo' }), /no thread replies/);
    process.env.HQ_TODAY = '2026-12-11';
    await assert.rejects(post(cfg, [chat], { channel: ch, text: 'Fri Dec 11 train: 3 tickets.', key: 'release:2026-12-11', source: 'demo' }), /only on 2026-12-10/);
  } finally { delete process.env.HQ_TODAY; }
  assert.equal(releaseRefusal({ key: 'release:2026-12-11', today: '2026-12-11', approved: true }), null);
  assert.equal(workdayBefore('2026-12-08'), '2026-12-07');
  assert.equal(workdayBefore('2026-12-14'), '2026-12-11');
});

test('with reply.reviewDigest set, a review:<KEY> post is queued, then sent as one list when due (3 h apart, work hours)', async () => {
  const { reviewDigestDue, sendReviewDigest } = await import('../src/core/gates.mjs');
  const ch = cfg.reply.allowedChannels[0];
  cfg.reply.reviewDigest = { everyMin: 180, hours: '0-24', workDays: [0, 1, 2, 3, 4, 5, 6], channel: ch, issueUrl: 'https://tracker.example/issue/' };
  try {
    const before = sent.length;
    const a = await post(cfg, [chat], { channel: ch, key: 'review:T-1', text: 'https://github.com/acme/api/pull/1 fix x', source: 'demo' });
    const b = await post(cfg, [chat], { channel: ch, key: 'review:T-2', text: 'PRs:\nhttps://github.com/acme/web/pull/2 fix y\nhttps://github.com/acme/api/pull/1 fix x', source: 'demo' });
    assert.equal(a.batched, true); assert.equal(b.batched, true);
    assert.equal(sent.length, before, 'nothing goes out per PR');
    await assert.rejects(post(cfg, [chat], { channel: ch, key: 'review:T-1', text: 'again', source: 'demo' }), /already queued/);
    assert.equal(reviewDigestDue(cfg), true);
    const r = await sendReviewDigest(cfg, [chat], { prState: () => 'OPEN' });
    assert.equal(r.sent, true);
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).text, '*PRs for review (2)*\n• <https://tracker.example/issue/T-1|T-1> <https://github.com/acme/api/pull/1|api#1>: fix x\n• <https://tracker.example/issue/T-2|T-2> <https://github.com/acme/web/pull/2|web#2>: fix y fix x');
    await post(cfg, [chat], { channel: ch, key: 'review:T-3', text: 'https://github.com/acme/api/pull/3 z', source: 'demo' });
    assert.equal(reviewDigestDue(cfg), false, 'the next digest waits 3 h');
    assert.equal(reviewDigestDue(cfg, new Date(Date.now() + 181 * 60e3)), true);
    cfg.reply.reviewDigest.hours = '0-0';
    assert.equal(reviewDigestDue(cfg, new Date(Date.now() + 181 * 60e3)), false, 'outside the hours nothing is sent');
  } finally { delete cfg.reply.reviewDigest; }
});

test('review digest: every link hidden in its label, agent openers dropped, one `key PR(s): summary` line per ping', async () => {
  const { composeDigest } = await import('../src/core/gates.mjs');
  const B = 'https://tracker.example/issue/';
  const ping = (id, key, text) => ({ id, key: `review:${key}`, text });
  const rd = composeDigest([
    ping('r1', 'T-1364', 'Hello, review request: <https://github.com/acme/api/pull/1323|api#1323> for <https://tracker.example/issue/T-1364|T-1364>: an agent can relist an unpaid lease.'),
    ping('r2', 'T-1731', 'PR for review: https://github.com/acme/web/pull/2828 — T-1731 rc twin of #2709'),
    ping('r3', 'T-933', 'T-933 image optimizer serves WebP only:\nhttps://github.com/acme/web/pull/2829 (rc)\nhttps://github.com/acme/web/pull/2830 (main)'),
    ping('r4', 'T-1689', 'T-1689: keep the deploy .env out of the Docker image (web https://github.com/acme/web/pull/2831, site https://github.com/acme/site/pull/313)'),
    ping('r5', 'T-1048', 'T-1048 (BE): internal notes. https://github.com/acme/api/pull/1322 into rc, CI green. Needs a review.'),
  ], 1900, B).text;
  assert.equal(rd, ['*PRs for review (5)*',
    `• <${B}T-1364|T-1364> <https://github.com/acme/api/pull/1323|api#1323>: an agent can relist an unpaid lease`,
    `• <${B}T-1731|T-1731> <https://github.com/acme/web/pull/2828|web#2828>: rc twin of #2709`,
    `• <${B}T-933|T-933> <https://github.com/acme/web/pull/2829|web#2829> (rc), <https://github.com/acme/web/pull/2830|web#2830> (main): image optimizer serves WebP only`,
    `• <${B}T-1689|T-1689> <https://github.com/acme/web/pull/2831|web#2831>, <https://github.com/acme/site/pull/313|site#313>: keep the deploy .env out of the Docker image`,
    `• <${B}T-1048|T-1048> <https://github.com/acme/api/pull/1322|api#1322> (rc): internal notes`].join('\n'));
  assert.doesNotMatch(rd.replace(/<https?:\/\/[^>|]+\|[^>]+>/g, ''), /https?:\/\//, 'no bare URL');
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
  sql("UPDATE outbox SET status = 'discarded' WHERE status = 'pending'");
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

test('a queued post links to the message it answers, else its thread root, else nothing (FN 2026-12-11)', async () => {
  const { outboxLink } = await import('../src/core/gates.mjs');
  const { upsert } = await import('../src/core/store.mjs');
  for (const ts of ['1796951166.477509', '1796973550.681639'])
    upsert('messages', { source: 'slack', id: `C000000000:${ts}`, channel: 'C000000000', thread: 'C000000000:1796951166.477509', text: 'x', at: new Date().toISOString(), url: `https://ws.slack.com/archives/C000000000/p${ts.replace('.', '')}` }, 'source,id');
  assert.equal(outboxLink({ thread: '1796951166.477509', key: 'reply:1796973550.681639' }), 'https://ws.slack.com/archives/C000000000/p1796973550681639');
  assert.equal(outboxLink({ thread: '1796951166.477509', key: 'remind:A-1' }), 'https://ws.slack.com/archives/C000000000/p1796951166477509');
  assert.equal(outboxLink({ thread: null }), null);
  assert.equal(outboxLink({ thread: '1.000001' }), null);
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
