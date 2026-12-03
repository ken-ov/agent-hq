import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchProject } from '../src/core/projects.mjs';

const P = [
  { name: 'Example Project', id: 'p1', state: 'started' },
  { name: 'Example Done', id: 'p2', state: 'completed' },
  { name: 'Example Twin', id: 'p3', state: 'backlog' },
  { name: 'Example Twin', id: 'p4', state: 'backlog' },
];

test('project: a task names an open project of the table, by name (any case) or id', () => {
  assert.equal(matchProject(P, 'example project').project.id, 'p1');
  assert.equal(matchProject(P, 'p4').project.name, 'Example Twin');
});

test('project: missing, unknown, closed or shared names are refused with the reason', () => {
  assert.match(matchProject(P, '').error, /project/);
  assert.match(matchProject(P, 'Exampel Projct').error, /Example Project/);
  assert.match(matchProject(P, 'Example Done').error, /completed/);
  assert.match(matchProject(P, 'Example Twin').error, /p3.*p4/);
});
