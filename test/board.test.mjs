import { minutesAgo } from './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { claim, claims, release } from '../src/core/board.mjs';
import { run, get, tx, dbFile } from '../src/core/store.mjs';

test('a claim has one owner: a second owner is refused and changes nothing, the owner extends it, an expired one is taken over', () => {
  assert.deepEqual(claim('PR-1', 'builder', { what: 'the fix' }), { ok: true });
  const held = claim('PR-1', 'reviewer', { what: 'a review' });
  assert.equal(held.ok, false);
  assert.equal(held.holder, 'builder');
  assert.equal(held.what, 'the fix');
  assert.deepEqual(claims().map((c) => [c.key, c.owner, c.what]), [['PR-1', 'builder', 'the fix']]);
  const before = get("SELECT until FROM claims WHERE key = 'PR-1'").until;
  assert.equal(claim('PR-1', 'builder', { what: 'the fix', hours: 8 }).ok, true);
  assert.ok(get("SELECT until FROM claims WHERE key = 'PR-1'").until > before);
  run("UPDATE claims SET until = ? WHERE key = 'PR-1'", minutesAgo(1));
  assert.equal(claim('PR-1', 'reviewer').ok, true);
  assert.equal(get("SELECT owner FROM claims WHERE key = 'PR-1'").owner, 'reviewer');
  assert.equal(release('PR-1', 'builder'), false);
  assert.equal(release('PR-1', 'reviewer'), true);
});

test('a transaction takes the write lock when it begins: a second process cannot write between its read and its write', () => {
  const other = new DatabaseSync(dbFile());
  other.exec('PRAGMA busy_timeout = 0;');
  try {
    tx(() => {
      assert.equal(get('SELECT count(*) AS n FROM claims').n >= 0, true); // only a read so far
      assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/);
    });
    other.exec('BEGIN IMMEDIATE'); other.exec('COMMIT'); // free again after the commit
  } finally { other.close(); }
});
