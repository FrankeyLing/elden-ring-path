import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPlanner, graceNetwork, travelBlock} from '../dist/journey/index.js';

const known = new Set(['ruins', 'church', 'gate']);
const rules = {version: 'guide', rule: 'allowed', graces: known, noDeparture: new Set(), noArrival: new Set()};
const facts = {version: 'guide', lit: known, fulfilled: new Set(['allowed']), keys: 1};
const query = {from: 'gate', to: 'chest', facts, preference: 'balanced', budget: 1000};
const edge = (from, to, cost, fields) => ({id: from + '-' + to, from, to, cost, risk: 0, ...fields});
const last = edge('ruins', 'chest', 12);
const walk = edge('gate', 'ruins', .5);

test('terrain-dependent walks require an explicit world and a verified forward binding', () => {
  const version = {snapshotId: 'test', rulesVersion: 'first'};
  const book = {schema: 1, ...version, routes: {ridge: ['gate', 'ruins', 52, 6]},
    pairs: {gate: {ruins: 'ridge'}}, crater: {ridge: ['detour', 74, 2]}};
  const api = graceNetwork(book, version, known, null);
  assert.equal(api.direct('ruins', 'gate'), undefined);
  assert.equal(api.direct('gate', 'ruins').state, 'terrain');
  assert.equal(api.direct('gate', 'ruins', 'crater').edge.id, 'detour');
  const plan = {...query, to: 'ruins'};
  assert.equal(api.solve(plan).walk.state, 'blocked');
  assert.equal(api.solve(plan, 'intact').walk.score, 52);
  assert.equal(api.solve(plan, 'crater').walk.score, 74);
  assert.equal(api.solve(plan, 'crater').travel.state, 'blocked');
  assert.throws(() => graceNetwork({...book, pairs: {}}, version, known, null));
  assert.throws(() => graceNetwork(book, version, known, {...version, rule: 'on', graces: [...known]}));
});

test('a cheaper walk does not suppress a distinct transfer to the same chest', () => {
  const planner = createPlanner([walk, last], rules);
  const result = planner.solve(query);
  assert.equal(result.walk.score, 12.5);
  assert.equal(result.travel.score, 13);
  assert.deepEqual(result.travel.route.map(e => e.id), ['dynamic-fast-travel:gate:ruins', last.id]);
  assert.deepEqual(result.walk.route.map(e => e.id), [walk.id, last.id]);
  assert.equal(planner.solve({...query, budget: 1}).walk.state, 'budget');
  assert.equal(planner.solve({...query, from: 'chest', to: 'gate'}).walk.state, 'blocked');
});

test('every departure and landing uses both activation and complete region rules', () => {
  for (const [settings, progress, reason] of [
    [null, facts, 'rules'],
    [{...rules, noDeparture: null}, facts, 'rules'],
    [{...rules, version: 'unknown'}, facts, 'rules'],
    [{...rules, noDeparture: new Set(['gate'])}, facts, 'departure'],
    [{...rules, noArrival: new Set(['ruins'])}, facts, 'arrival'],
    [rules, {...facts, lit: new Set(['gate'])}, 'unlit-arrival'],
    [rules, {...facts, lit: new Set(['ruins'])}, 'unlit-departure'],
    [rules, {...facts, fulfilled: new Set()}, 'condition'],
  ]) {
    assert.equal(travelBlock(settings, progress, 'gate', 'ruins'), reason);
    const result = createPlanner([walk, last], settings).solve({...query, facts: progress});
    assert.equal(result.travel.state, 'blocked', reason);
    assert.equal(result.walk.state, 'available');
  }
  assert.equal(travelBlock(rules, facts, 'gate', 'gate'), 'same');
});

test('keep the key for the second seal and respect persistent gates', () => {
  const gates = [edge('gate', 'ruins', 1, {unlock: {id: 'early', keys: 1}}),
    edge('gate', 'valley', 2), edge('valley', 'ruins', 3),
    edge('ruins', 'chest', 4, {unlock: {id: 'late', keys: 1}})];
  const planner = createPlanner(gates, null);
  assert.equal(planner.solve(query).walk.score, 9);
  assert.equal(planner.solve({...query, facts: {...facts, keys: 0}}).walk.state, 'blocked');
  const opened = planner.solve({...query, facts: {...facts, fulfilled: new Set(['early'])}}).walk;
  assert.equal(opened.score, 5);
  assert.equal(opened.remainingKeys, 0);
  assert.deepEqual(opened.opened, ['late']);
});

test('an invalid detour cannot be displayed or hide a longer legal approach', () => {
  const edges = [edge('church', 'gate', 0), edge('gate', 'chest', 2)];
  const short = createPlanner(edges, rules).solve(query);
  assert.equal(short.travel.state, 'blocked');
  const alternate = createPlanner([...edges, edge('ruins', 'chest', 9)], rules).solve(query);
  assert.equal(alternate.travel.score, 10);
  assert.equal(alternate.walk.score, 2);
  assert.equal(createPlanner(edges, rules).solve({...query, budget: 12}).travel.state, 'budget');
});

test('one sweep uses the same gates, walking distance and transfer eligibility as point planning', () => {
  const planner = createPlanner([last, edge('gate', 'ruins', 10), edge('gate', 'locked', 1, {
    unlock: {id: 'seal', keys: 2},
  })], rules);
  const result = planner.approaches(query);
  assert(result.complete);
  assert.equal(result.costs.has('locked'), false);
  assert.deepEqual(result.costs.get('chest'), {meters: 12, transfers: 1});
  assert.equal(planner.solve(query).travel.score, 13);
  const none = {...facts, lit: new Set(['gate'])};
  assert.deepEqual(planner.approaches({...query, facts: none}).costs.get('chest'), {meters: 22, transfers: 0});
  assert.equal(planner.approaches({...query, budget: 1}).complete, false);
});

test('forbidden branches, invalid weights, risk and ties', () => {
  const north = edge('gate', 'north', 4);
  const south = edge('gate', 'south', 4);
  const options = [north, south, edge('north', 'chest', 3), edge('south', 'chest', 3),
    edge('gate', 'cave', 0, {conditions: ['unlocked']}), edge('cave', 'chest', 0),
    edge('gate', 'chest', 3, {risk: 4})];
  for (const list of [options, [...options].reverse()]) {
    const plan = createPlanner(list, null);
    assert.equal(plan.solve(query).walk.route[0].id, north.id);
    assert.equal(plan.solve({...query, preference: 'fast'}).walk.route[0].to, 'chest');
  }
  for (const value of [Infinity, NaN, -1]) assert.throws(() => createPlanner([edge('a', 'b', value)], null));
  assert.throws(() => createPlanner([north, north], null));
});
