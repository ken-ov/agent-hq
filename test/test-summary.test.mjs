import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testSummaryError } from '../src/core/test-summary.mjs';

const FULL = '## Test summary\nEnvironment: staging\nCase 1: create (Passed)\n1. Log in\n2. Save\nExpected: saved\nActual: saved\n**Evidence**\n```\n201 {"id":1}\n```';

test('test summary: a full summary passes, evidence included', () => {
  assert.equal(testSummaryError(FULL, { needEvidence: true }), null);
});

test('test summary: each missing part is named', () => {
  assert.match(testSummaryError(FULL.replace('Environment: staging\n', '')), /Environment/);
  assert.match(testSummaryError(FULL.replace(/Expected.*\n/, '')), /Expected/);
  assert.match(testSummaryError(FULL.replace(/Actual.*\n/, '')), /Actual/);
  assert.match(testSummaryError(FULL.replace(' (Passed)', '')), /Passed, Failed or Not tested/);
  assert.match(testSummaryError('1. open\n2. save\n✅ works'), /Environment/);
  assert.match(testSummaryError(FULL.replace(/\*\*Evidence[\s\S]*/, ''), { needEvidence: true }), /Evidence/);
});
