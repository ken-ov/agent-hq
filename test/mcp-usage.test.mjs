import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCalls, denied, unusedTools, unusedLine, UNUSED_LIMIT } from '../src/core/mcp-usage.mjs';

test('MCP tool names no transcript called are counted per server; denied ones and called ones are not', () => {
  const calls = parseCalls('  12 mcp__lin__getIssue\n   1 mcp__pw__click\nnoise\n');
  assert.equal(calls.size, 2);
  assert.equal(calls.get('mcp__lin__getIssue'), 12);
  assert.ok(denied('mcp__lin__a', ['mcp__lin__a']) && denied('mcp__lin__a', ['mcp__lin']));
  assert.ok(!denied('mcp__linear__a', ['mcp__lin']) && !denied('mcp__lin__b', ['mcp__lin__a']));
  const rows = unusedTools({ lin: ['getIssue', 'getCycles', 'gone'], pw: ['click'] }, ['mcp__lin__gone'], calls);
  assert.equal(rows[0].loaded, 2);
  assert.deepEqual(rows[0].unused, ['mcp__lin__getCycles']);
  assert.equal(rows[1].unused.length, 0);
});

test('the unused-names line appears only past the limit, with the count, the token cost and the server', () => {
  const many = { server: 'lin', loaded: 80, unused: Array.from({ length: UNUSED_LIMIT + 1 }, (_, i) => `mcp__lin__t${i}`) };
  assert.equal(unusedLine([{ ...many, unused: many.unused.slice(1) }]), null);
  assert.match(unusedLine([many]), /^MCP-UNUSED 31 tool names \(about 0\.6k tokens on every turn\).*lin 31 of 80/);
});
