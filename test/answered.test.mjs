import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.mjs';
import { sinkFor } from '../src/core/sink.mjs';
import { run, get } from '../src/core/store.mjs';
import { derive, openItems, item, setStatus, replyVerdict, bugVerdict, commentVerdict, BLOCKER_REASON, readableTags, direct, holding, UNSURE_MAX_MIN, waitingThreads } from '../src/core/inbox.mjs';
import { context, issueContext, mailContext, parseVerdict, judgeAnswered, answeredDue } from '../src/core/answered.mjs';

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

test('words written before the ask never close it; a later reply or the ask itself can', () => {
  const c = context({ owner: O, askId: 'b', thread: [{ id: 'a', author: O, text: 'the default is fourteen days', at: '2026-01-01T08:00:00Z' }, { id: 'b', author: 'u-p', text: 'does due at signing mean within fourteen days?', at: '2026-01-01T09:00:00Z' }, { id: 'c', author: O, text: 'no, on the signing day', at: '2026-01-01T10:00:00Z' }] });
  const close = (quote) => parseVerdict(JSON.stringify({ waiting: false, why: 'x', quote, confidence: 0.95 }), c.text, c.since).verdict.close;
  assert.equal(close('the default is fourteen days'), false);
  assert.equal(close('no, on the signing day'), true);
  assert.equal(close('does due at signing mean within fourteen days'), true);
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

test('the reply rule hands over three more guesses: an untagged direct message, a follow-up to an unanswered tag, an answer given to someone else', () => {
  const dmCtx = { ...ctx, dm: true };
  const q = m('1', 'u-alice', 'how long has Bao been on the project?', '2');
  assert.match(replyVerdict(q, [q], dmCtx).reason, /direct message/);
  assert.equal(replyVerdict(q, [q], dmCtx).unsure, true);
  assert.equal(replyVerdict(q, [q], ctx), null);
  assert.equal(replyVerdict(m('2', 'u-alice', 'thanks', '2'), [], dmCtx), null);
  assert.ok(direct('D0123ABCDEF') && direct('mpdm-a--b-1') && direct('dm-tien') && !direct('#team') && !direct('DEPLOYS'));
  const ask = m('3', 'u-alice', '<@u-owner> the token expired, can you renew it?', '2', O); const more = m('4', 'u-alice', 'ping me when it is done, I will port the build', '3');
  assert.equal(replyVerdict(ask, [ask, more], ctx), null);
  assert.match(replyVerdict(more, [ask, more], ctx).reason, /tagged you and that you have not answered/);
  assert.equal(replyVerdict(more, [ask, more, m('5', O, 'renewed', '4')], ctx), null);
  const cost = m('6', 'u-alice', '<@u-owner> does this setting cost more?', '2', O);
  assert.match(replyVerdict(cost, [cost, m('7', O, '<@u-bob> RC is back, please retest', '3', 'u-bob')], ctx).reason, /addressed to someone else/);
  assert.equal(replyVerdict(cost, [cost, m('7', O, 'no extra cost', '3')], ctx), null);
});

test('a team post, an issue comment and a mail: sure where the rule can be, unsure where it only guesses', () => {
  const b = (text, over = {}, mentions = '') => bugVerdict({ text, mentions }, { owner: O, answered: false, ...over });
  assert.deepEqual(b('Login is broken on mobile'), { reason: 'bug report without a task or answer' });
  assert.equal(b('the listing page is blank on prod').unsure, true);
  assert.equal(b('PR for review + approve: https://github.com/acme/web/pull/12'), null);
  assert.equal(b('the listing page is blank', { answered: true }), null);
  assert.equal(b('<@u-owner> the listing page is blank', {}, O), null);
  const c = (body, o = {}, x = {}) => commentVerdict({ body, assignee: 'u-alice', issue_author: O, ...o }, { owner: O, handle: 'sam', ownerCommented: false, newest: true, ...x });
  assert.equal(c('status', { assignee: O }).unsure, undefined);
  assert.match(c('https://tracker.example/acme/profiles/sam can you review?', { issue_author: 'u-x' }).reason, /mentions you/);
  assert.match(c('@sam please check', { issue_author: 'u-x' }).reason, /mentions you/);
  assert.equal(c('On point 5: which reports does the data team run?').unsure, true);
  assert.equal(c('Verified on staging', { issue_author: 'u-x' }, { ownerCommented: true }).unsure, true);
  assert.equal(c('@bao I updated it, please test again'), null);
  assert.equal(c('Verified on staging', { issue_author: 'u-x' }), null);
  assert.equal(c('an older note', {}, { newest: false }), null);
  assert.equal(c('mail sam+test@example.com created', { issue_author: 'u-x' }), null);
  // A tag plus a blocker is an unblock for the owner, never a status note; on the owner's own issue too.
  const blk = 'https://tracker.example/acme/profiles/sam **Back to Backlog, blocked by K-1: no files to parse yet.** cc https://tracker.example/acme/profiles/pat';
  assert.equal(c(blk, { issue_author: 'u-x' }).blocker, true);
  assert.equal(c(blk, { issue_author: 'u-x' }).reason, BLOCKER_REASON);
  assert.equal(c('@sam please check', { issue_author: 'u-x' }).blocker, undefined);
  assert.equal(c('blocked by K-1', { assignee: O }).blocker, undefined);
  assert.equal(readableTags(blk), '@sam **Back to Backlog, blocked by K-1: no files to parse yet.** cc @pat');
  assert.equal(readableTags('[@Pat](https://tracker.example/x/profiles/pat) yes'), '@Pat yes');
  const ic = issueContext({ issue: { key: 'K-9', title: 'Test accounts', state: 'In Progress', assignee_name: 'Alice' }, owner: O, askId: 'b', why: 'a guess', comments: [{ id: 'a', author: O, body: 'reuse the preview list', at: '2026-01-01T04:00:00Z' }, { id: 'b', author: 'u-alice', author_name: 'Alice', body: 'On point 5: which reports?', at: '2026-01-01T06:03:00Z' }] });
  assert.match(ic.text, /## The issue\nK-9 Test accounts[\s\S]*OWNER: reuse the preview list\n>>> ASK \[01-01 06:03\] Alice: On point 5[\s\S]*## Why a script could not decide\na guess/);
  const mc = mailContext({ mail: { author: 'no-reply@accounts.example.com', text: 'Critical security alert: saved passwords found online', at: '2026-01-02T01:00:00Z' }, earlier: [{ author: 'no-reply@accounts.example.com', text: 'New sign-in', at: '2026-01-01T01:00:00Z' }] });
  assert.match(mc.text, /## The mail[\s\S]*>>> ASK[^\n]*no-reply@accounts\.example\.com: Critical security alert[\s\S]*## Earlier mails of the same thread[\s\S]*New sign-in/);
});

test('an unsure comment and an unsure mail stay hidden until read: settled is done with the reason, the one that needs the owner opens, nothing is read twice', async () => {
  s.issue({ key: 'K-20', title: 'Test accounts', stateType: 'started', assignee: 'u-alice', author: O, createdAt: minutesAgo(900), updatedAt: minutesAgo(5) });
  s.comment({ id: 'k20a', issueKey: 'K-20', author: O, body: 'reuse the preview list', at: minutesAgo(90) });
  s.comment({ id: 'k20b', issueKey: 'K-20', author: 'u-alice', body: 'On point 5: which reports does the data team run, and do they read the DB with SQL?', at: minutesAgo(60) });
  s.issue({ key: 'K-21', title: 'Soil map', stateType: 'started', assignee: 'u-alice', author: O, createdAt: minutesAgo(900), updatedAt: minutesAgo(5) });
  s.comment({ id: 'k21a', issueKey: 'K-21', author: 'u-alice', body: 'Verified on staging, build 1104: 0 error lines in 24 h', at: minutesAgo(50) });
  s.message({ kind: 'mail', id: 'um1', author: 'no-reply@lounge.example', text: 'Daily digest: here is what members posted today', unread: true, at: minutesAgo(40) });
  s.message({ kind: 'mail', id: 'um2', author: 'no-reply@accounts.example.com', text: 'Critical security alert: some of your saved passwords were found online', unread: true, at: minutesAgo(30) });
  derive(cfg);
  const mine = ['comment:demo:k20b', 'comment:demo:k21a', 'mail:demo:um1', 'mail:demo:um2'];
  assert.deepEqual(mine.map((r) => item(r).status), ['unsure', 'unsure', 'unsure', 'unsure']);
  assert.ok(!openItems().some((i) => mine.includes(i.ref)));
  const calls = [];
  const runner = { ask: async ({ input }) => { calls.push(input); const settled = /Verified on staging|Daily digest/.test(input.split('## Why')[0]) && !/which reports/.test(input);
    return { text: JSON.stringify(settled ? { waiting: false, why: 'nothing is asked', quote: /Verified/.test(input) ? '0 error lines in 24 h' : 'here is what members posted today', confidence: 0.95 } : { waiting: true, why: 'it needs the owner', quote: 'x', confidence: 0.9 }) }; } };
  await judgeAnswered(cfg, runner);
  const read = calls.filter((c) => /which reports|Verified on staging|Daily digest|saved passwords/.test(c));
  assert.equal(read.length, 4);
  assert.ok(read.every((c) => /## Why a script could not decide/.test(c)));
  assert.deepEqual(mine.map((r) => item(r).status), ['open', 'done', 'done', 'open']);
  assert.match(item('comment:demo:k20b').reason, /haiku read it: it needs the owner/);
  assert.match(item('comment:demo:k21a').note, /nothing is asked.*read by haiku/);
  const n = calls.length; await judgeAnswered(cfg, runner);
  assert.equal(calls.length, n);
  derive(cfg);
  assert.equal(item('mail:demo:um1').status, 'done');
});

test('an answer that is not a verdict is stored with what was read: the same conversation is not sent to the model again every pass', async () => {
  s.message({ id: 'bad1', channel: '#team', author: 'u-alice', text: '<@u-owner> which bucket holds the exports?', mentions: [O], at: minutesAgo(9) });
  s.message({ id: 'bad2', channel: '#team', thread: 'bad1', author: O, text: 'ok, let me check', at: minutesAgo(8) });
  derive(cfg);
  assert.equal(item('ask:demo:bad1').status, 'unsure');
  let calls = 0;
  const runner = { ask: async ({ input }) => { if (!/>>> ASK[^\n]*which bucket/.test(input)) return { text: JSON.stringify({ waiting: true, why: 'x', quote: 'x', confidence: 0.9 }) }; calls++; return { text: 'I think it is probably answered.' }; } };
  const first = await judgeAnswered(cfg, runner);
  assert.equal(first.read.find((r) => r.ref === 'ask:demo:bad1').action, 'error');
  assert.equal(calls, 1);
  assert.equal(item('ask:demo:bad1').status, 'open'); // a guess never ends in silence
  await judgeAnswered(cfg, runner); await judgeAnswered(cfg, runner);
  assert.equal(calls, 1);
  // The conversation changed: it is read again.
  s.message({ id: 'bad3', channel: '#team', thread: 'bad1', author: 'u-alice', text: 'any news?', at: minutesAgo(1) });
  await judgeAnswered(cfg, runner);
  assert.equal(calls, 2);
});

test('a teammate blocker closes only with the key of the task that tracks the unblock', () => {
  run(`INSERT OR REPLACE INTO items (ref, id, kind, source, summary, reason, status, at) VALUES ('comment:t:blk', 99001, 'comment', 't', 'K-47 Parse leases: blocked', ?, 'open', ?)`, BLOCKER_REASON, new Date().toISOString());
  assert.throws(() => setStatus('comment:t:blk', 'dismissed', { note: 'their own status note on K-47' }), /tracks the unblock/);
  assert.throws(() => setStatus('comment:t:blk', 'done', { note: 'nothing to do' }), /tracks the unblock/);
  assert.equal(setStatus('comment:t:blk', 'done', { note: 'K-12 tracks it, replied' }).status, 'done');
});

test("the assignee's own status note on an issue the owner filed opens nothing; a question in it, or another author, still does", () => {
  const O = 'u-owner';
  const c = (body, o = {}) => commentVerdict({ body, assignee: 'u-alice', author: 'u-alice', issue_author: O, ...o }, { owner: O, handle: 'sam', ownerCommented: false, newest: true });
  for (const b of ['PR into rc: https://example.com/acme/web/pull/408 CI green, regression test added.', '## RC results (staging)\n\n**RC test: PASS** (test account)',
    '**RC test: PASS** - [x] a full load of `/account?tab=leases` makes 0 status calls', 'Moved to Backlog: not scheduled yet, will re-plan with a new due date.',
    '**Not picked into release-train-22-12-26** - its commit needs another task first.', '**✅ Verified on RC (staging, build ea7e7d70)** - the list loads', '**Test summary** all cases passed',
    '**Test summary**\n\n```\nselect id from t where user_id = ?\n```'])
    assert.equal(c(b), null, b);
  for (const b of ['PR into rc: https://example.com/acme/web/pull/1 could you review it?', '**RC test: PASS** but `x` looks odd, what do you think?', 'Fixed, thanks', 'Moved to Backlog: can you take this over'])
    assert.equal(c(b)?.unsure, true, b);
  assert.equal(c('**Test summary** all cases passed', { author: 'u-bob' })?.unsure, true);
});
