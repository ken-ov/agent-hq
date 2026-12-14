import { minutesAgo, CONFIG, HOME } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A stakeholder with an approval channel (FN 2026-12-09): every post there waits in the outbox for the owner.
writeFileSync(join(HOME, 'hq.config.json'), JSON.stringify({
  ...CONFIG,
  reply: { ...CONFIG.reply, allowedChannels: ['#team', '#core'], approvalChannels: ['#core'] },
  stakeholders: [{ name: 'Pat', ids: { demo: 'u-pat' }, channel: '#core' }],
  stakeholderLoop: { readyStates: ['Verified'], staleHours: 36 },
}));
const { loadConfig } = await import('../src/core/config.mjs');
const { init } = await import('../src/core/workspace.mjs');
const { sinkFor } = await import('../src/core/sink.mjs');
const S = await import('../src/core/stakeholders.mjs');
const cfg = loadConfig();

test('setup', () => {
  init();
  const sink = sinkFor('demo');
  sink.message({ id: 'p1', channel: '#core', author: 'u-pat', text: 'first issues: ABC-1 ABC-2', at: minutesAgo(60) });
  sink.message({ id: 'p2', channel: '#core', author: 'u-pat', text: 'and ABC-3', at: minutesAgo(50) });
  sink.issue({ key: 'ABC-1', title: 'Banner opens the wrong page', state: 'Verified', stateType: 'started', assignee: 'u-alice', assigneeName: 'Alice A', updatedAt: minutesAgo(10), labels: ['Prod 2026-12-11'], dueDate: '2026-12-10', url: 'https://tracker.example/ABC-1' });
  sink.issue({ key: 'ABC-2', title: 'Hunting lease layout', state: 'Verified', stateType: 'started', assignee: 'u-alice', assigneeName: 'Alice A', updatedAt: minutesAgo(10) });
  sink.issue({ key: 'ABC-3', title: 'Signing flow for new owners', state: 'In Progress', stateType: 'started', assignee: null, updatedAt: minutesAgo(10) });
});

test('a watched issue with no owner is an inbox item', () => {
  const its = S.items(cfg, Date.now());
  assert.deepEqual(its.map((i) => i.ref), ['stakeholder-owner:ABC-3']);
});

test('the report logic is gone: no plan, queue, reply or daily text; items() stays (FN 2026-12-14)', () => {
  for (const f of ['plan', 'queue', 'threadReply', 'dailyText', 'dailyDue', 'batchOpen']) assert.equal(S[f], undefined, f);
  assert.equal(typeof S.items, 'function');
});
