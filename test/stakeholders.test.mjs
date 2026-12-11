import { minutesAgo, CONFIG, HOME } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A stakeholder with an approval channel (FN 2026-12-09): every post there waits in the outbox for the owner.
writeFileSync(join(HOME, 'hq.config.json'), JSON.stringify({
  ...CONFIG,
  reply: { ...CONFIG.reply, allowedChannels: ['#team', '#core'], approvalChannels: ['#core'] },
  stakeholders: [{ name: 'Pat', ids: { demo: 'u-pat' }, channel: '#core', dailyUpdate: { until: '2026-12-18', fromHour: 19 } }],
  stakeholderLoop: { readyStates: ['Verified'], staleHours: 36 },
}));
const { loadConfig } = await import('../src/core/config.mjs');
const { init } = await import('../src/core/workspace.mjs');
const { sinkFor } = await import('../src/core/sink.mjs');
const S = await import('../src/core/stakeholders.mjs');
const { outbox } = await import('../src/core/gates.mjs');
const cfg = loadConfig();
const sent = [];
const chat = { id: 'demo', post: async (m) => { sent.push(m); return { id: `out-${sent.length}` }; } };

test('setup', () => {
  init();
  const sink = sinkFor('demo');
  sink.message({ id: 'p1', channel: '#core', author: 'u-pat', text: 'first issues: ABC-1 ABC-2', at: minutesAgo(60) });
  sink.message({ id: 'p2', channel: '#core', author: 'u-pat', text: 'and ABC-3', at: minutesAgo(50) });
  sink.issue({ key: 'ABC-1', title: 'Banner opens the wrong page', state: 'Verified', stateType: 'started', assignee: 'u-alice', assigneeName: 'Alice A', updatedAt: minutesAgo(10), labels: ['Prod 2026-12-11'], dueDate: '2026-12-10', url: 'https://tracker.example/ABC-1' });
  sink.issue({ key: 'ABC-2', title: 'Hunting lease layout', state: 'Verified', stateType: 'started', assignee: 'u-alice', assigneeName: 'Alice A', updatedAt: minutesAgo(10) });
  sink.issue({ key: 'ABC-3', title: 'Signing flow for new owners', state: 'In Progress', stateType: 'started', assignee: null, updatedAt: minutesAgo(10) });
});

test('one reply per stakeholder: greets, lists every watched issue with title by stage (due date only on in review / in progress), and thanks', () => {
  const p = S.plan(cfg, Date.parse('2026-12-09T05:00:00Z'));
  const replies = p.filter((m) => m.kind === 'reply');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].thread, 'p1');
  assert.equal(replies[0].text, ["Hi <@u-pat>, here's where your issues stand:", '*Ready to test*',
    '• <https://tracker.example/ABC-1|ABC-1> Banner opens the wrong page', '• ABC-2 Hunting lease layout',
    '*In progress*', '• ABC-3 Signing flow for new owners — no owner', 'Let us know if anything looks off. Thanks!'].join('\n'));
  assert.deepEqual(replies[0].marks, ['stakeholder:u-pat:ABC-1:ready', 'stakeholder:u-pat:ABC-2:ready']);
});

test('autoReport false plans nothing for that stakeholder', () => {
  const off = { ...cfg, stakeholders: cfg.stakeholders.map((x) => ({ ...x, autoReport: false })) };
  assert.equal(S.plan(off, Date.parse('2026-12-09T05:00:00Z')).length, 0);
});

test('the daily post is due once per working day from fromHour, never after until', () => {
  const s = cfg.stakeholders[0];
  assert.equal(S.dailyDue(cfg, s, null, Date.parse('2026-12-09T19:00:00Z')), true);
  assert.equal(S.dailyDue(cfg, s, null, Date.parse('2026-12-09T18:59:00Z')), false);
  assert.equal(S.dailyDue(cfg, s, '2026-12-09', Date.parse('2026-12-09T20:00:00Z')), false);
  assert.equal(S.dailyDue(cfg, s, null, Date.parse('2026-12-12T20:00:00Z')), false); // Saturday
  assert.equal(S.dailyDue(cfg, s, null, Date.parse('2026-12-21T20:00:00Z')), false); // after until
  const text = S.dailyText(cfg, S.watchList(s), Date.parse('2026-12-09T20:00:00Z'));
  assert.match(text, /^Hello everyone, here is the status for 2026-12-09: .+\.\n/);
  assert.match(text, /\*Ready to test\*\n• <https:\/\/tracker\.example\/ABC-1\|ABC-1> .* — Alice$/m);
  assert.doesNotMatch(text, /due 2026-12-10/);
  assert.doesNotMatch(text, /Prod 2026-12-11/);
  assert.match(text, /\*In progress\*\n• ABC-3 .* — no owner/);
});

test('with postHour the channel batch opens only from that hour on a working day, once a day', () => {
  const s = { ...cfg.stakeholders[0], postHour: 18 };
  assert.equal(S.batchOpen(cfg, s, null, Date.parse('2026-12-09T17:59:00Z')), false);
  assert.equal(S.batchOpen(cfg, s, null, Date.parse('2026-12-09T18:00:00Z')), true);
  assert.equal(S.batchOpen(cfg, s, '2026-12-09', Date.parse('2026-12-09T20:00:00Z')), false);
  assert.equal(S.batchOpen(cfg, s, null, Date.parse('2026-12-12T18:00:00Z')), false); // Saturday
  assert.equal(S.batchOpen(cfg, cfg.stakeholders[0], null, Date.parse('2026-12-09T05:00:00Z')), true);
});

test('a watched issue with no owner is an inbox item', () => {
  const its = S.items(cfg, Date.now());
  assert.deepEqual(its.map((i) => i.ref), ['stakeholder-owner:ABC-3']);
});

test('queue(): the posts wait in the outbox for the owner, nothing is sent, and they are owed no more', async () => {
  const n = await S.queue(cfg, [chat], Date.parse('2026-12-09T20:00:00Z'));
  assert.equal(n, 2);
  assert.equal(sent.length, 0);
  const q = outbox().filter((e) => e.channel === '#core');
  assert.equal(q.length, 2);
  assert.ok(q.some((e) => e.thread === 'p1') && q.some((e) => e.key === 'stakeholder-daily:2026-12-09'));
  assert.equal(S.plan(cfg, Date.parse('2026-12-09T20:30:00Z')).length, 0);
});

test('postHour may name a half hour: 17.5 opens the batch from 17:30, not 17:29 (FN 2026-12-11)', () => {
  const s = { ...cfg.stakeholders[0], postHour: 17.5 };
  assert.equal(S.batchOpen(cfg, s, null, Date.parse('2026-12-09T17:29:00Z')), false);
  assert.equal(S.batchOpen(cfg, s, null, Date.parse('2026-12-09T17:30:00Z')), true);
});
