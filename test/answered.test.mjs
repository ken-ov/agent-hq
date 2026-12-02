import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { run, get } from '../src/core/store.mjs';
import { derive, openItems, item, replyVerdict, holding, UNSURE_MAX_MIN, waitingThreads } from '../src/core/inbox.mjs';
import { context, parseVerdict, judgeAnswered, answeredDue } from '../src/core/answered.mjs';

const cfg = loadConfig();
const s = sinkFor('demo');
const O = 'u-owner'; const ctx = { owner: O, isTeammate: (id) => id === 'u-alice' };
const m = (id, author, text, at, mentions = '') => ({ id, author, text, at, mentions });

test('the reply rule is sure only where it can be: a direct tag opens, a closer or a stranger thread is nothing, a real answer settles it', () => {
  const ask = m('1', 'u-alice', '<@u-owner> can you look?', '2', O);
  assert.deepEqual(replyVerdict(ask, [ask], ctx), { reason: 'tagged you, no reply yet' });
  assert.equal(replyVerdict(m('2', 'u-alice', '<@u-owner> thanks!', '2', O), [], ctx), null);
  assert.equal(replyVerdict(m('3', 'u-alice', 'anyone seen the build?', '2'), [], ctx), null);
  assert.equal(replyVerdict(ask, [ask, m('4', O, 'yes, merged it', '3')], ctx), null);
});

test('every guess is handed over as unsure, never dropped', () => {
  const root = m('r', O, 'release plan', '1');
  assert.equal(replyVerdict(m('1', 'u-alice', 'hi <@u-bob> as <@u-owner> said, can you confirm?', '2', `u-bob,${O}`), [], ctx).unsure, true);
  const out = m('2', 'u-peter', 'I updated the list, please check', '2');
  assert.match(replyVerdict(out, [root, out], ctx).reason, /outside the team/);
  const ask = m('3', 'u-alice', '<@u-owner> which env?', '2', O);
  assert.equal(replyVerdict(ask, [ask, m('4', O, 'ok, let me check', '3')], ctx).unsure, true);
  assert.ok(holding('<@U1> let me look') && !holding('use the sandbox, it is on'));
});

test('an unsure item is not listed, opens with a fresh id when promoted, and opens by itself with no verdict in time', () => {
  s.message({ id: 'root1', channel: '#team', author: O, text: 'release plan', at: minutesAgo(60) });
  s.message({ id: 'u1', channel: '#team', thread: 'root1', author: 'u-peter', text: 'I changed the dates, fine for you?', at: minutesAgo(50) });
  derive(cfg);
  assert.equal(item('ask:demo:u1').status, 'unsure');
  assert.ok(!openItems().some((i) => i.ref === 'ask:demo:u1'));
  assert.deepEqual(waitingThreads('demo').includes('root1'), true);
  run("UPDATE items SET updated = ? WHERE ref = 'ask:demo:u1'", minutesAgo(UNSURE_MAX_MIN + 5));
  derive(cfg);
  assert.equal(item('ask:demo:u1').status, 'open');
  assert.match(item('ask:demo:u1').reason, /no model verdict in time/);
});

test('the model reads the thread with the ask marked and edits dated, and later channel messages apart', () => {
  const c = context({ owner: O, askId: 'c', thread: [{ id: 'a', author: 'u-t', author_name: 'Tien', text: 'PR for review', at: '2026-01-01T08:00:00Z', edited: '2026-01-01T09:05:00Z' }, { id: 'b', author: O, text: 'add the link too', at: '2026-01-01T09:00:00Z' }, { id: 'c', author: 'u-t', author_name: 'Tien', text: 'updated, sorry', at: '2026-01-01T09:06:00Z' }], after: [{ id: 'd', author: O, text: 'This is live.', at: '2026-01-01T10:00:00Z' }], why: 'a guess' });
  assert.match(c.text, /edited 01-01 09:05\] Tien: PR for review\n\[01-01 09:00\] OWNER: add the link too\n>>> ASK \[01-01 09:06\] Tien: updated, sorry\n\n## Later messages[\s\S]*OWNER: This is live\.\n\n## Why a script could not decide\na guess/);
  assert.equal(c.ownerWrote, true);
  const v = (o) => parseVerdict(JSON.stringify(o), c.text);
  assert.equal(v({ waiting: false, why: 'x', quote: 'updated,  sorry', confidence: 0.9 }).verdict.close, true);
  assert.equal(v({ waiting: false, why: 'x', quote: 'he said it is fine', confidence: 0.99 }).verdict.close, false);
  assert.equal(v({ waiting: false, why: 'x', quote: 'This is live.', confidence: 0.5 }).verdict.close, false);
  assert.equal(v({ waiting: true, why: 'x', quote: 'This is live.', confidence: 1 }).verdict.close, false);
  assert.equal(parseVerdict('no json', c.text).ok, false);
});

test('a pass closes an ask the owner answered outside the thread, opens an unsure one that waits, asks nothing for a plain tag, and never asks twice', async () => {
  s.message({ id: 'g1', channel: '#grp', author: 'u-peter', text: '<@u-owner> still holding off on this one?', mentions: [O], at: minutesAgo(40) });
  s.message({ id: 'g1a', channel: '#grp', author: O, text: 'Yes, still on hold until the list arrives', at: minutesAgo(30) });
  s.message({ id: 'g2', channel: '#grp2', author: 'u-peter', text: '<@u-owner> can you review my plan today?', mentions: [O], at: minutesAgo(40) });
  s.message({ id: 'root3', channel: '#grp3', author: O, text: 'the plan', at: minutesAgo(60) });
  s.message({ id: 'g3', channel: '#grp3', thread: 'root3', author: 'u-peter', text: 'which env do we use for it', at: minutesAgo(40) });
  derive(cfg);
  const calls = [];
  const runner = { ask: async ({ system, input, model }) => { calls.push({ system, input, model }); return { text: JSON.stringify(/still on hold/.test(input.split('## Written in OTHER')[0]) ? { waiting: false, why: 'answered in the channel', quote: 'Yes, still on hold until the list arrives', confidence: 0.95 } : { waiting: true, why: 'a question for the owner', quote: 'which env do we use for it', confidence: 0.9 }) }; } };
  assert.equal(answeredDue(cfg, runner), true);
  const mine = (r) => Object.fromEntries(r.read.filter((o) => /:g[123]$/.test(o.ref)).map((o) => [o.ref.split(':')[2], o.action]));
  const first = await judgeAnswered(cfg, runner);
  assert.deepEqual(mine(first), { g1: 'closed', g2: 'waits', g3: 'opened' });
  assert.equal(item('ask:demo:g1').status, 'done');
  assert.match(item('ask:demo:g1').note, /answered in the channel.*read by haiku/);
  assert.equal(item('ask:demo:g3').status, 'open');
  assert.ok(calls.every((c) => c.model === 'haiku' && /no tools/.test(c.system)) && calls.filter((c) => /g1|still holding|which env/.test(c.input)).length === 2);
  derive(cfg);
  assert.equal(item('ask:demo:g1').status, 'done');
  const n = calls.length; const again = await judgeAnswered(cfg, runner);
  assert.equal(calls.length, n);
  assert.equal(get("SELECT closed FROM answered WHERE ref = 'ask:demo:g1'").closed, 1);
  assert.equal(mine(again).g1, undefined);
  assert.equal((await judgeAnswered(cfg, {})).skipped, 'runner "command" has no ask');
});

test('an ask met in another channel is read with that channel and closed; an unsure small-model verdict is read once by the bigger model', async () => {
  s.message({ id: 'e1', channel: 'dm-tien', author: 'u-alice', text: '<@u-owner> can you share the repo of your bots when it is ready?', mentions: [O], at: minutesAgo(30) });
  s.message({ id: 'e2', channel: '#lab', author: O, text: 'Agent HQ is now open source: github.com/acme/agent-hq', at: minutesAgo(20) });
  s.message({ id: 'e3', channel: '#lab', thread: 'e2', author: 'u-alice', text: 'Thanks, it gives me ideas', at: minutesAgo(10) });
  s.message({ id: 'e4', channel: '#other', author: O, text: 'unrelated standup note', at: minutesAgo(5) });
  derive(cfg);
  const calls = [];
  const runner = { ask: async ({ input, model }) => { calls.push({ input, model }); if (!/>>> ASK[^\n]*share the repo/.test(input)) return { text: JSON.stringify({ waiting: true, why: 'still asked', quote: 'x-not-there', confidence: 0.9 }) };
    return { text: JSON.stringify(model === 'haiku' ? { waiting: false, why: 'maybe shared elsewhere', quote: 'now open source', confidence: 0.6 } : { waiting: false, why: 'shared in #lab and thanked', quote: 'Thanks, it gives me ideas', confidence: 0.9 }) }; } };
  await judgeAnswered(cfg, runner);
  const mine = calls.filter((c) => />>> ASK[^\n]*share the repo/.test(c.input));
  assert.deepEqual(mine.map((c) => c.model), ['haiku', 'sonnet']);
  assert.match(mine[0].input, /OTHER channels[\s\S]*\(#lab\)[^\n]*now open source[\s\S]*\(#lab\)[^\n]*Thanks, it gives me ideas[\s\S]*\(#other\)[^\n]*unrelated standup note/);
  assert.equal(item('ask:demo:e1').status, 'done');
  assert.match(item('ask:demo:e1').note, /read by sonnet/);
  assert.equal(context({ owner: O, thread: [{ id: 'a', author: 'u-x', text: 'q', at: '1' }], elsewhere: [{ id: 'b', author: O, text: 'a post', at: '2' }] }).ownerWrote, false);
});
