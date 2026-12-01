import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, loadConfig, parseEnv, DEFAULTS } from '../src/core/config.mjs';

const base = { ...DEFAULTS, owner: { name: 'O' } };

test('a valid config has no errors and keeps defaults', () => {
  const cfg = loadConfig();
  assert.deepEqual(validate(cfg), []);
  assert.equal(cfg.dispatcher.tickSeconds, 30);
  assert.equal(cfg.web.port, 4400);
});

test('an agent cannot review itself', () => {
  const errors = validate({ ...base, agents: [{ id: 'dev', reviewedBy: 'dev' }] });
  assert.match(errors.join(), /dev must have kind "reviewer"|cannot review itself/);
});

test('a reviewer must have kind reviewer, and must exist', () => {
  assert.match(validate({ ...base, agents: [{ id: 'a', reviewedBy: 'b' }, { id: 'b' }] }).join(), /must have kind "reviewer"/);
  assert.match(validate({ ...base, agents: [{ id: 'a', reviewedBy: 'ghost' }] }).join(), /not an agent/);
});

test('duplicate and malformed agent ids are refused', () => {
  assert.match(validate({ ...base, agents: [{ id: 'a' }, { id: 'a' }] }).join(), /defined twice/);
  assert.match(validate({ ...base, agents: [{ id: 'Bad Id' }] }).join(), /kebab-case/);
});

test('parseEnv reads KEY=value and strips quotes', () => {
  assert.deepEqual(parseEnv('A=1\n# c\nB="two words"\nC=\'x\''), { A: '1', B: 'two words', C: 'x' });
});
