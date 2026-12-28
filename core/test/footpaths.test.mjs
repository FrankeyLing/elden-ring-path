import assert from 'node:assert/strict';
import test from 'node:test';
import {gateIds, graceNetwork, openFootpaths, selectedFootpaths, readTrack, trailStop} from '../dist/journey/index.js';

const version = {snapshotId: 'b'.repeat(64), rulesVersion: 'test'};
const named = (id, kind) => ({id, kind, name: id, aliases: [], en: ''});
const position = {layer: 'M00', point: [1, 1]};
const [seal] = gateIds();
const none = new Set();

function sample() {
  const sites = [];
  const routes = new Map();
  function place(siteId, origin, points, {depart = true, floor = 'valley', level = 'walk'} = {}) {
    const routeId = level === 'here' ? null : 'route-' + siteId;
    const access = {origin, routeId, meters: routeId ? 20 : 0, level};
    sites.push({siteId, claimId: 'claim-' + siteId, name: siteId, area: origin, position, access});
    if (level !== 'walk') return;
    const evidence = {routeId, canDepart: depart, links: [],
      parts: [{floor, anchors: points.map(([x]) => 'mark-' + x), reverse: true}]};
    routes.set(routeId, {trace: {id: routeId, parts: [{points}]}, evidence});
  }
  const catalog = {format: 1, audience: 'internal', ...version, withdrawn: {},
    graces: ['tower', 'bridge'].map(id => ({...named(id, 'grace'), position, area: 'valley'})),
    items: [named('stone', 'item')], sources: [{sourceId: 'rock', items: ['stone'], method: '拾取',
      title: '石头', action: '拾取', finish: '领取', requirements: [], sites, taskClaimId: null}]};
  const book = {schema: 1, ...version, pairs: {tower: {bridge: 'ladder'}}, crater: {},
    routes: {ladder: ['tower', 'bridge', 15, 2]}, restrictions: {gates: {ladder: [seal]}, terrain: {}}};
  const edition = {version, audience: 'internal',
    registry: async name => ({catalog, 'grace-walks': book})[name],
    routeOrder: ids => [...ids], route: async id => routes.get(id).trace,
    connection: async id => routes.get(id).evidence};
  return {place, book, edition, routes};
}

test('one walk traverses two separate junctions and retains directed, expandable spans', async () => {
  const {place, edition} = sample();
  const start = [0, 0, 0], fork = [9, 0, 0], bend = [11, 0, 0];
  place('shield', 'tower', [start, fork, [9, 0, 1]]);
  place('wood', 'tower', [start, fork, [10, 0, 0], bend, [12, 0, 0]]);
  place('seed', 'tower', [start, bend, [11, 0, 1]]);
  const net = await openFootpaths(edition, 'M00');
  const route = net.walk('shield', 'seed', none);
  assert.equal(route.meters, 4);
  assert.deepEqual(route.roads.filter(r => r.segment).map(({segment: s}) =>
    [s.routeId, s.first, s.last]), [['route-shield', 2, 1], ['route-wood', 1, 3], ['route-seed', 1, 2]]);
  assert.equal(net.walk('seed', 'shield', none).meters, 4);
  assert.equal(net.walk('tower', 'shield', none).meters, 10);
});

test('a shared pixel, floor name or landing cannot bypass a gate or grant a return', async () => {
  const {place, edition, book} = sample();
  const line = [[0, 0, 0], [2, 0, 0]];
  place('a', 'tower', line);
  place('ceiling', 'tower', line, {floor: 'cave'});
  place('upper', 'tower', [[0, 0, 0], [2, 0, 1]]);
  place('b', 'bridge', line);
  place('buried', 'tower', line);
  book.restrictions.terrain['route-buried'] = 'crater';
  place('here', 'bridge', [], {level: 'here'});
  place('note', 'tower', [], {level: 'recorded'});
  place('end', 'tower', line, {depart: false});
  const net = await openFootpaths(edition, 'M00');
  const opened = new Set([seal]);
  assert.equal(net.walk('a', 'ceiling', none).meters, 4);
  assert.ok(net.walk('a', 'upper', none).meters > 4);
  assert.equal(net.walk('a', 'end', none).meters, 0);
  assert.equal(net.walk('end', 'a', none).state, 'blocked');
  assert.equal(net.walk('a', 'b', none).state, 'blocked');
  assert.equal(net.walk('a', 'b', opened).meters, 19);
  assert.equal(net.walk('a', 'here', opened).meters, 17);
  assert.equal(net.walk('a', 'b', none).state, 'blocked');
  assert.equal(net.walk('b', 'a', opened).state, 'blocked');
  for (const id of ['note', 'buried']) assert.equal(net.walk('a', id, opened).state, 'missing');
  const crater = await openFootpaths(edition, 'M00', 'crater');
  assert.equal(crater.walk('tower', 'buried', opened).meters, 2);
});

test('a drop permits leaving the landing but blocks walking back up', async () => {
  const {place, edition, routes} = sample();
  place('ledge', 'tower', [[0, 0, 0], [2, 0, 0]]);
  const {trace, evidence} = routes.get('route-ledge');
  trace.parts.push({points: [[2, -5, 0], [4, -5, 0]]});
  evidence.parts.push({floor: 'lower', anchors: ['low', null], reverse: true});
  evidence.links.push({kind: 'native_transfer', forward: true, reverse: false, rise: -5, meters: 0});
  const net = await openFootpaths(edition, 'M00');
  assert.equal(net.walk('tower', 'ledge', none).meters, 4);
  assert.equal(net.walk('ledge', 'tower', none).state, 'blocked');
  evidence.links[0].forward = false;
  await assert.rejects(openFootpaths(edition, 'M00'), /incomplete pickup/);
});

test('junction identities survive repacking and insertion of unrelated routes', async () => {
  const {place, edition} = sample();
  const start = [0, 0, 0], fork = [3, 0, 0];
  place('seed', 'tower', [start, fork, [3, 0, 4]]);
  place('sword', 'tower', [start, fork, [7, 0, 0]]);
  const path = async () => (await openFootpaths(edition, 'M00')).walk('seed', 'sword', none).roads;
  const before = await path();
  assert(before.some(e => e.segment));
  place('ring', 'bridge', [start, [5, 0, 0]]);
  edition.routeOrder = ids => [...ids].reverse();
  assert.deepEqual(await path(), before);
});

test('a one-sided door protects just its crossing, including inside a compressed span', async () => {
  const {place, edition, book} = sample();
  const hall = [[0, 0, 0], [2, 0, 0], [4, 0, 0], [6, 0, 0]];
  place('entry', 'tower', [hall[0], hall[1], [2, 0, 1]]);
  place('fern', 'tower', [...hall, [6, 0, 1]]);
  place('lily', 'tower', [...hall, [6, 0, 2]]);
  const door = 'flag:20018540';
  book.restrictions.thresholds = {};
  for (const id of ['route-fern', 'route-lily']) {
    book.restrictions.gates[id] = [door];
    book.restrictions.thresholds[id] = [[door, 1, 2]];
  }
  const net = await openFootpaths(edition, 'M00');
  assert.equal(net.walk('tower', 'entry', none).meters, 3);
  assert.equal(net.walk('entry', 'fern', none).state, 'blocked');
  assert.equal(net.walk('tower', 'lily', none).state, 'blocked');
  assert.equal(net.walk('fern', 'lily', none).meters, 3);
  assert.equal(net.walk('lily', 'tower', none).meters, 8);
  assert.equal(net.walk('entry', 'fern', new Set([door])).meters, 6);
  book.restrictions.thresholds['route-fern'] = [[door, 4, 5]];
  await assert.rejects(openFootpaths(edition, 'M00'), /threshold outside track/);
  book.restrictions.thresholds['route-fern'] = [[door, 1, 3]];
  await assert.rejects(openFootpaths(edition, 'M00'), /threshold direction/);
});

test('a surveyed turn cannot cross a one-way descent in reverse or borrow a different anchor', async () => {
  const {place, edition, routes} = sample();
  place('fern', 'tower', [[0, 0, 0], [3, 0, 0]]);
  const id = 'route-fern';
  const {trace, evidence} = routes.get(id);
  trace.parts.push({points: [[3, -5, 0], [6, -5, 0]]});
  evidence.parts.push({floor: 'lower', anchors: ['land', 'bend'], reverse: true});
  evidence.links.push({kind: 'drop', forward: true, reverse: false, rise: -5, meters: 0});
  const track = await readTrack(edition, id, 'tower');
  const bend = {part: 1, point: 1, anchor: 'bend'};
  assert.equal(trailStop(track, bend, false).distance, 6);
  assert.equal(trailStop(track, {part: 0, point: 1, anchor: 'mark-3'}, true).distance, 3);
  assert.throws(() => trailStop(track, bend, true), /trail return/);
  assert.throws(() => trailStop(track, {...bend, anchor: 'land'}, false), /trail anchor/);
  evidence.links[0].forward = false;
  assert.throws(() => trailStop(track, bend, false), /trail crossing/);
  evidence.canDepart = false;
  assert.throws(() => trailStop(track, {part: 0, point: 1, anchor: 'mark-3'}, true), /trail departure/);
});

test('a selected pickup keeps the hall key and the return latch on opposite sides', async () => {
  const {place, edition, book} = sample();
  const first = [0, 0, 0], door = [3, 0, 0];
  place('key', 'tower', [first, door, [3, 0, 1]]);
  place('room', 'tower', [first, door, [12, 0, 0]]);
  place('island', 'bridge', [first, [5, 0, 0]]);
  const hall = 'manor:drawing-room-access', latch = 'flag:16008552';
  book.restrictions.gates['route-room'] = [hall];
  book.restrictions.thresholds = {'route-room': [[hall, 1, 2], [latch, 2, 1]]};
  const catalog = await edition.registry('catalog');
  const graces = catalog.graces;
  const network = graceNetwork(book, version, graces.map(g => g.id), null);
  const sites = catalog.sources[0].sites.slice(0, 2);
  const {walk, tracks} = await selectedFootpaths(edition, network, {layer: 'M00', graces, sites});
  assert.deepEqual([...tracks.keys()], ['route-key', 'route-room']);
  assert.equal(walk('island', 'key', none).state, 'missing');
  assert.equal(walk('tower', 'key', none).meters, 4);
  assert.equal(walk('key', 'room', new Set([latch])).state, 'blocked');
  assert.equal(walk('room', 'key', new Set([hall])).state, 'blocked');
  const full = await openFootpaths(edition, 'M00');
  for (const [from, to, condition] of [['room', 'key', latch], ['key', 'room', hall]]) {
    const permission = new Set([condition]);
    assert.equal(walk(from, to, permission).meters, 10);
    assert.deepEqual(walk(from, to, permission), full.walk(from, to, permission));
    assert.equal(walk(from, to, none).state, 'blocked');
  }
});
