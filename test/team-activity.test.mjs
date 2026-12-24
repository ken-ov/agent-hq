import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { brief } from '../src/core/brief.mjs';
import { teamActivity, workingHours, liveReport, parseNote } from '../src/core/team-activity.mjs';

const wed = Date.parse('2026-12-02T05:00:00Z');
const ago = (h) => new Date(wed - h * 3600e3).toISOString();
const people = {
  nam: { name: 'N', ids: { chat: 'UN', tracker: 'LN' } },
  tai: { name: 'T', ids: { chat: 'UT', tracker: 'LT' } },
  hoa: { name: 'H', ids: { chat: 'UH', tracker: 'LH' } },
};

test('team activity: newest evidence is the latest chat message or tracker comment, with its source and age in working hours; no evidence within the silent limit = silent', () => {
  const rows = teamActivity({
    people, now: wed,
    messages: [{ source: 'chat', author: 'UN', at: ago(3) }, { source: 'chat', author: 'UT', at: ago(40) }],
    comments: [{ source: 'tracker', author: 'LT', at: ago(5) }, { source: 'tracker', author: 'LH', at: ago(200) }],
  });
  const by = Object.fromEntries(rows.map((r) => [r.person, r]));
  assert.equal(by.nam.newest.source, 'chat message');
  assert.equal(Math.round(by.nam.ageWh), 3);
  assert.equal(by.tai.newest.source, 'tracker comment');
  assert.equal(by.tai.silent, false);
  assert.equal(by.hoa.silent, true);
});

test('working hours: only the configured work days count, in the configured UTC offset', () => {
  const fri = Date.parse('2026-12-04T10:00:00Z'); const mon = Date.parse('2026-12-07T10:00:00Z');
  assert.equal(workingHours(fri, mon), 24);
  assert.equal(workingHours(fri, mon, { utcOffsetMinutes: 420 }), 24);
  const friLate = Date.parse('2026-12-04T20:00:00Z'); const satEarly = Date.parse('2026-12-05T02:00:00Z');
  assert.equal(workingHours(friLate, satEarly), 4);
  assert.equal(workingHours(friLate, satEarly, { utcOffsetMinutes: 420 }), 0, 'Friday 20:00 UTC is already Saturday at UTC+7');
  assert.equal(workingHours(friLate, satEarly, { workDays: [6] }), 2);
});

test('team activity: open tasks name their blocker; a started task idle over the limit with no blocker is stuck, a blocked one is not, a finished one is not open', () => {
  const rows = teamActivity({
    people, now: wed,
    issues: [
      { key: 'C-1', assignee: 'LN', state: 'In Progress', state_type: 'started', updated_at: ago(60), labels: '' },
      { key: 'C-2', assignee: 'LN', state: 'Blocked', state_type: 'started', updated_at: ago(90), labels: '' },
      { key: 'C-4', assignee: 'LN', state: 'In Progress', state_type: 'started', updated_at: ago(90), labels: 'waiting-on-vendor' },
      { key: 'C-3', assignee: 'LN', state: 'Done', state_type: 'completed', updated_at: ago(99), labels: '' },
    ],
  });
  const nam = rows.find((r) => r.person === 'nam');
  assert.equal(nam.open.length, 3);
  assert.deepEqual(nam.stuck, ['C-1']);
  assert.equal(nam.open.find((o) => o.key === 'C-2').blocker, 'Blocked');
  assert.equal(nam.open.find((o) => o.key === 'C-4').blocker, 'waiting-on-vendor');
});

test('team activity reads the store for the configured team, and the brief shows it', () => {
  const s = sinkFor('demo');
  s.message({ id: 'ta1', channel: '#team', author: 'u-alice', text: 'pushed the fix', at: minutesAgo(30) });
  s.issue({ key: 'TA-1', title: 'Thing', stateType: 'started', state: 'Blocked', assignee: 'u-alice', createdAt: minutesAgo(100), updatedAt: minutesAgo(50) });
  const cfg = loadConfig();
  const rows = liveReport(cfg);
  assert.deepEqual(rows.map((r) => r.person), ['alice']);
  assert.equal(rows[0].newest.source, 'demo message');
  assert.equal(rows[0].open[0].blocker, 'Blocked');
  assert.match(brief(cfg), /## Team activity[\s\S]*- Alice: demo message .* · open 1 \(blocked: TA-1\)/);
  // A session that works one task is not sent the inbox, the open tasks or team activity: one line says where they are.
  const forTask = brief(cfg, { task: true });
  assert.ok(!/## Team activity|## Inbox|## Tasks|## Tracker issues/.test(forTask));
  assert.match(forTask, /Task session: .*`hq brief` prints them/);
});

test('team activity: a task note with blocker, owner and next, newer than the issue update and under noteDays old, names the blocker; older than the issue, partial or expired does not', () => {
  const note = (h, extra = {}) => ({ at: wed - h * 3600e3, blocker: 'waits for QA', owner: 'qa', next: 'verify', ...extra });
  const issues = ['C-1', 'C-4', 'C-5', 'C-6'].map((key) => ({ key, assignee: 'LN', state: 'In Review', state_type: 'started', updated_at: ago(60), labels: '' }));
  const rows = teamActivity({ people, now: wed, issues, notes: { 'C-1': note(2), 'C-4': note(80), 'C-5': note(2, { next: '' }), 'C-6': note(24 * 9) } });
  assert.equal(rows[0].stuck.join(), 'C-4,C-5,C-6');
  assert.match(rows[0].open.find((o) => o.key === 'C-1').blocker, /^note:/);
  const pn = parseNote('# C-1\nblocker: waits for QA\nowner: qa\nnext: verify\nupdated: 2026-12-04T08:00:00Z by someone\n');
  assert.deepEqual([pn.blocker, pn.owner, pn.next, pn.at], ['waits for QA', 'qa', 'verify', Date.parse('2026-12-04T08:00:00Z')]);
});

test('idle-no-blocker: every stuck key with its person, `new` when no note was ever written, `expired` when a stale note exists', async () => {
  const { idleNoBlocker } = await import('../src/core/team-activity.mjs');
  const got = idleNoBlocker([{ person: 'a', stuck: ['C-1', 'C-2'] }, { person: 'b', stuck: ['C-3'] }], { 'C-2': { blocker: 'x', owner: 'y', next: 'z', at: 0 } });
  assert.deepEqual(got.map((x) => `${x.key}:${x.person}:${x.kind}`), ['C-1:a:new', 'C-2:a:expired', 'C-3:b:new']);
});

test('team notes: an agent with teamNotes gets ONE reason per working day from fromHour while started tasks sit idle with no blocker; none on a weekend or once marked', async () => {
  const { reasonFor } = await import('../src/core/dispatcher.mjs');
  const { kv } = await import('../src/core/store.mjs');
  const s = sinkFor('demo');
  const old = new Date(Date.now() - 30 * 864e5).toISOString();
  s.issue({ key: 'TN-1', title: 'Idle', stateType: 'started', state: 'In Progress', assignee: 'u-alice', createdAt: old, updatedAt: old });
  const cfg = loadConfig();
  const agent = { id: 'notes', roles: [], teamNotes: { fromHour: 9 } };
  const wed = (h) => new Date(2026, 11, 9, h); const sat = new Date(2026, 11, 12, 10);
  assert.match(reasonFor(cfg, agent, wed(10)) ?? '', /^team-notes (.*,)?TN-1(,|$)/);
  assert.equal(reasonFor(cfg, agent, wed(8)), null);
  assert.equal(reasonFor(cfg, agent, sat), null);
  assert.equal(reasonFor(cfg, { ...agent, teamNotes: undefined }, wed(10)), null);
  kv('team-notes:notes', '2026-12-09');
  assert.equal(reasonFor(cfg, agent, wed(10)), null);
});
