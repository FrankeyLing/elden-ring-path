import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCatalog} from '../dist/catalog/index.js';
import {graceNetwork, planPickup, journeyCatalog, loadPath, gateFor, encodeShare, restoreShare} from '../dist/journey/index.js';

const version = {manifest: 'a'.repeat(64), snapshotId: 'b'.repeat(64), programVersion: '1', toolVersion: '2', rulesVersion: 'first'};
const edition = {version, audience: 'public'};
const position = {point: [50, 20], layer: 'M00'};
const target = {itemId: 'sword', sourceId: 'reward', siteId: 'chest', claimId: 'one'};
const name = (id, kind) => ({id, kind, name: id, aliases: [], en: id});
const ids = ['start', 'ruins'];
const places = createCatalog({...version, format: 1, audience: edition.audience, withdrawn: {},
  items: [name('sword', 'weapon')], graces: ids.map(id => ({...name(id, 'grace'), position, area: 'river'})),
  sources: [{sourceId: 'reward', items: ['sword'], method: '拾取', title: '宝箱', action: '打开宝箱', finish: '查看物品',
    requirements: [], taskClaimId: null, sites: [{...target, area: 'river', name: 'chest', position,
      access: {routeId: 'cellar', meters: 272, level: 'recorded', origin: 'ruins'}}]}]}, version.snapshotId, 'public');
const graph = graceNetwork({...version, schema: 1, pairs: {start: {ruins: 'road'}}, crater: {},
  routes: {road: ['start', 'ruins', 2754, 0]}}, version, ids,
  {...version, rule: 'allowed', graces: ids, noDeparture: [], noArrival: []});
const facts = {lit: new Set(ids), fulfilled: new Set(['allowed']), keys: 0, version: 'first'};
const query = {version, target, preference: 'balanced', origin: 'start', revision: null, sequence: 5};
const plan = (q = query, f = facts) => planPickup(q, edition, places, graph, {facts: f, budget: 500});

test('the comparison keeps the exact site, a local preview has no approach, and a share restores it', () => {
  const choice = plan();
  assert.equal(choice.answers.walk.path.walkingMeters, 3026);
  assert.equal(choice.answers.travel.path.walkingMeters, 272);
  for (const answer of Object.values(choice.answers)) {
    assert.equal(answer.path.sections.at(-1).to.nodeId, 'chest');
    assert.equal(answer.reachable, null);
  }
  assert.equal(plan({...query, origin: null}).answers.local.path.sections.length, 1);
  assert.equal(plan(query, {...facts, lit: new Set(['start'])}).answers.travel.reason, 'unlit-arrival');
  assert.throws(() => plan({...query, target: {...target, claimId: 'wrong'}}));
  const lookup = journeyCatalog(edition, places, graph);
  const share = encodeShare(choice, 'travel', lookup);
  const restored = restoreShare(share, lookup, () => ({reachable: false, claimable: null, reasons: ['dark']}));
  assert.equal(restored.state, 'preview');
  assert.equal(restored.original.sections[0].to.nodeId, 'ruins');
});

test('break the trace on travel and reject a 0.11 metre step between adjoining walks', async () => {
  const choice = plan();
  const trace = (id, x) => ({id, guide: {steps: [[]]}, receipt: {}, parts: [{points: [[x, 1, 1], [1, 1, 1]]}]});
  const reader = {route: async id => trace(id, 1.11)};
  await assert.rejects(loadPath(choice.answers.walk.path, reader), /junction/);
  assert.equal((await loadPath(choice.answers.travel.path, reader))[0].trace, null);
  assert.equal((await loadPath(choice.answers.walk.path, {route: async id => trace(id, 1.08)})).length, 2);
  assert.equal(gateFor({mechanism: {kind: 'lift'}}), undefined);
  assert.throws(() => gateFor({mechanism: {kind: 'forsakenImp', flag: 2}}));
});
