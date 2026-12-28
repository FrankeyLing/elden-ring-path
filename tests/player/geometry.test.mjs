import assert from 'node:assert/strict';
import test from 'node:test';
import {atlasOffset} from '../../core/dist/catalog/atlas.js';
import {displayPart, guidedLines, itineraryLayer, itineraryOverlay, pathView, walkView} from '../../player/views/geometry.js';
import {guidance, pendingAnchor} from '../../player/views/landmarks.js';

const origin = {id: 'grace-start', position: {layer: 'surface', point: [400, 300]}};
const site = {name: '地窖', position: {layer: 'surface', point: [430, 300]}};

test('a trip ending at a lift opens on a layer with directions or a recorded walk', () => {
  const exit = {name: '井底', position: {layer: 'depths', point: [50, 60]}};
  const lift = {...site, directions: '乘梯下行'};
  assert.equal(itineraryLayer([lift, exit], 'depths'), 'surface');
  assert.equal(itineraryLayer([{...origin, preview: [{}]}, site, exit], 'depths'), 'surface');
  assert.equal(itineraryLayer([lift, {...exit, preview: [{}]}, exit], 'depths'), 'depths');
  assert.equal(itineraryLayer([lift, {...exit, directions: '步行过桥'}, exit], 'depths'), 'depths');
  assert.equal(itineraryLayer([origin, exit], 'depths'), 'depths');
});

test('instruction numbering spans a whole itinerary without drawing gaps or projecting across layers', () => {
  const exit = {name: '出口', position: {layer: 'depths', point: [50, 60]}};
  const points = [
    {...origin, name: '出发', walk: '门前'},
    {...site, directions: '过桥'},
    {...origin, name: '桥头', directions: '走到井口'},
    {name: '井口', directions: '乘梯下行'},
    {...exit, directions: '乘梯上行'},
    site,
  ];
  const {lines, pins} = itineraryOverlay(points);
  assert.deepEqual(lines, [{kind: 'directions', layer: 'surface', points: [site.position.point, origin.position.point]}]);
  assert.deepEqual(pins.map(p => [p.id, p.count, p.layer]), [
    ['directions:1', 1, 'surface'], ['directions:2', 2, 'surface'],
    ['directions:3', 3, 'surface'], ['directions:4', 4, 'depths'],
  ]);
  assert.deepEqual(pins[2].point, origin.position.point);
  assert.deepEqual(itineraryOverlay([origin, site]), {lines: [], pins: []});
});

const xyz = (i, height = 9, offset = 0) => [20 + 5 * i, height, -4 + offset];
const xy = i => [400 + 5 * i, 300];
const route = {
  id: 'walk-out', parts: [{points: [0, 1, 2, 3, 4, 5, 6].map(i => xyz(i))}],
  guide: {steps: [0, 1, 3, 5, 6].map(i => [0, i, 0, '向东']), labels: [], levels: ['地表']},
};
// The return retraces only the middle two edges, with additional samples in each.
// 回程只有中间两条边沿原路返回，每条边都比去程多一个采样点。
const featured = {routeId: route.id, guide: {}, return: [[
  xyz(6), xyz(5, 9, 2), xyz(4), xyz(3.5), xyz(3), xyz(2.5), xyz(2), xyz(1, 9, -2), xyz(0),
]]};
const view = () => walkView(route, {origin, site, featured});
const draw = (walk, confirmed, mode) => guidedLines(walk, guidance(walk.steps, confirmed, mode));
const active = lines => lines.filter(l => l.kind === 'active');
const summary = lines => lines.filter(l => l.kind !== 'return').map(l => [l.kind, l.first, l.points.length]);

test('crop each registered origin once and leave an ordinary walk unchanged', () => {
  const points = [[10, 3, -22], [12, 4, -24]];
  const frame = {layer: 'M01', point: [722, 2270]};
  const assets = {M01: ['underground', 6400, 6912, -512, -2048]};
  const expected = {points, frame: {layer: 'M01', point: [210, 222]}};
  assert.deepEqual(displayPart({points, frame}, assets), expected);
  assert.deepEqual(displayPart({points, frame}, assets), expected);
  assert.deepEqual(displayPart({points}, assets), {points});
});

test('keep lift landings and nearby pins aligned across the old underground cut', () => {
  const assets = {M01: ['underworld-readable-atlas/underground-native-runtime.webp', 6400, 6912, -512, -2048]};
  const frame = {layer: 'M01', point: [2300, 4500]};
  for (const [x, y] of [[1650, 4050], [2850, 4990], [1649, 4050], [2850, 4991],
    [2132.586, 4384.014], [2405.615, 4460.487], [5278.0649, 6673.5182]]) {
    const points = [[x - frame.point[0], 0, frame.point[1] - y]];
    const part = displayPart({points, frame}, assets);
    assert.deepEqual(part.frame.point, [1788, 2964]);
  }
});

test('correct each known sheet once and preserve unrelated registrations', () => {
  for (const [layer, sheet, expected] of [
    ['M01', ['/assets/maps/underworld-readable-atlas/underground-native-runtime.webp',
      6400, 6912, -512, -2048], [-512, -1536]],
    ['M10', ['/assets/maps/elden-ring-game-snapshot-review/tiles/M10/map-runtime.webp',
      5120, 6144, -2816, -2560], [-2816, -1792]],
  ]) {
    const [file, w, h, dx, dy] = sheet;
    const offset = registration => atlasOffset(layer, registration, 5100, 5900);
    assert.deepEqual(offset(sheet), expected);
    assert.deepEqual(offset([file, w, h, ...expected]), expected);
    assert.deepEqual(atlasOffset('M00', sheet, 5100, 5900), [dx, dy]);
    for (const variant of [
      ['copy' + file, w, h, dx, dy], [file, w + 1, h, dx, dy], [file, w, h + 1, dx, dy],
      [file, w, h, dx + 1, dy], [file, w, h, dx, dy + 1],
    ]) assert.deepEqual(offset(variant), variant.slice(3));
  }
});

test('the map follows measured landings without moving steps or drawing unrecorded gaps', () => {
  const footholds = [[3, 4, 1], [3, 1, 2]];
  const trace = {
    id: 'roof',
    parts: [{points: [[0, 0, 0], [2, 0, 0]]}, {points: [[3, 1, 2], [5, 1, 2]]}],
    guide: {labels: [], levels: ['Roof'], steps: [[0, 1, 0, '起跳', '', '', '', '衔接'], [1, 0, 0, '落脚']]},
    receipt: {gaps: [{reason: 'stone_steps'}]},
  };
  const draw = () => walkView(trace, {origin, site});
  const before = draw();
  assert.deepEqual(before.lines[0].points, [[400, 300], [402, 300]]);
  const gap = trace.receipt.gaps[0];
  gap.footholds = footholds;
  const after = draw();
  assert.deepEqual(after.steps, before.steps);
  assert.deepEqual(after.lines[0].points, [[400, 300], [402, 300], [403, 299], [403, 298]]);
  assert.deepEqual(after.lines[1], before.lines[1]);
  assert.equal(trace.parts[0].points.length, 2);
  for (const bad of [[], [[3, 0, 2]], [[NaN, 3, 0], ...footholds]]) {
    gap.footholds = bad;
    assert.throws(draw, /Invalid footholds/);
  }
  gap.footholds = footholds;
  trace.parts[1].frame = {point: [400, 300], layer: 'depths'};
  assert.throws(draw, /Invalid footholds/);
});

test('a lift changes coordinate frames without connecting the lever to the walking line', () => {
  const trace = {
    id: 'walk-bridge',
    parts: [
      {frame: {point: [-7168, 16640], layer: 'M00'}, points: [[12155, 999, 13160], [12108, 1004, 13114]]},
      {frame: {point: [4497, 3321], layer: 'M00'}, points: [[436, -67, -204], [418, -66, -214]]},
    ],
    links: [{rise: 14.1059}],
    guide: {labels: [], levels: ['Tower'], steps: [[0, 1, 0, '跳进侧门', '', '', '', '衔接'], [1, 0, 0, '前进']]},
    receipt: {crossMap: true, gaps: [{mechanism: {kind: 'towerLift', recall: [450, -81, -198]}}]},
  };
  const walk = walkView(trace, {origin, site});
  assert.deepEqual(walk.lines.map(l => l.points), [[[4987, 3480], [4940, 3526]], [[4933, 3525], [4915, 3535]]]);
  assert.deepEqual(walk.steps[0].recall, [4947, 3519]);
  assert.deepEqual(walk.steps[1].point, [4933, 3525]);
  assert.equal(walk.steps[0].rise, 14.1059);
  assert.equal(walk.steps[0].recallLabel, '下层召回拉杆');
  const descent = structuredClone(trace);
  descent.parts.reverse();
  descent.links[0].rise = -112;
  descent.receipt.gaps[0].mechanism = {kind: 'towerLift', ascend: false, recall: [436, 30, -198]};
  const [boarding] = walkView(descent, {origin, site}).steps;
  assert.deepEqual(boarding.recall, [4933, 3519]);
  assert.equal(boarding.recallLabel, '上层召回拉杆');
  assert.equal(boarding.label, '上层登梯处');
  trace.parts[1].frame.layer = 'M01';
  const tunnel = walkView(trace, {origin, site});
  assert.deepEqual(tunnel.lines.map(l => l.layer), ['M00', 'M01']);
});

test('return markers follow the recorded return and the remaining lines preserve their detours', () => {
  const walk = view();
  assert.deepEqual(walk.markers.map(m => [m.kind, m.point]), [
    ['return', xy(6)], ['fork', xy(4)], ['fork', xy(2)],
  ]);
  assert.equal(new Set(walk.markers.map(m => m.id)).size, 3);
  assert.deepEqual(summary(walk.lines), [['walk', 0, 3], ['both', 2, 3], ['walk', 4, 3]]);
  assert.deepEqual(walk.lines.filter(l => l.kind === 'return').map(l => l.points), [
    [xy(6), [425, 298], xy(4)], [xy(2), [405, 302], xy(0)],
  ]);
});

test('the same map position on another floor does not create a turn or a shared edge', () => {
  const upper = {...featured, return: [[xyz(6, 14), xyz(5, 14), xyz(4, 14)]]};
  const walk = walkView(route, {origin, site, featured: upper});
  assert.deepEqual(walk.markers, []);
  assert.deepEqual(walk.lines.map(l => l.kind), ['walk', 'return']);
  const other = {position: {layer: 'underground'}};
  const hidden = walkView(route, {origin, site: other, featured});
  assert.deepEqual(hidden.lines, []);
  assert.deepEqual(hidden.markers, []);
  assert(hidden.steps.every(s => s.point === null));
});

test('preview, pending legacy progress, an unknown position and the final confirmation have no arrow', () => {
  const walk = view();
  const confirmed = walk.steps[1].anchor;
  for (const [previous, mode] of [[confirmed, undefined], [undefined, 'each'], [pendingAnchor(confirmed), 'each'],
    ['obsolete', 'landmarks'], [walk.steps.at(-1).anchor, 'each']]) {
    assert.deepEqual(draw(walk, previous, mode), walk.lines);
  }
});

test('confirmation splits a continuous line at the two recorded step positions', () => {
  const walk = walkView(route, {origin, site});
  const lines = draw(walk, walk.steps[1].anchor, 'each');
  assert.deepEqual(summary(lines), [['walk', 0, 2], ['active', 1, 3], ['walk', 3, 4]]);
  assert.deepEqual(active(lines)[0].points, [xy(1), xy(2), xy(3)]);
});

test('the arrow moves across split shared edges without changing the saved geometry or the return', () => {
  const walk = view();
  const original = structuredClone(walk);
  const first = draw(walk, walk.steps[1].anchor, 'each');
  const next = draw(walk, walk.steps[2].anchor, 'each');
  assert.deepEqual(summary(first), [
    ['walk', 0, 2], ['active', 1, 2], ['active', 2, 2], ['both', 3, 2], ['walk', 4, 3],
  ]);
  assert.deepEqual(summary(next), [
    ['walk', 0, 3], ['both', 2, 2], ['active', 3, 2], ['active', 4, 2], ['walk', 5, 2],
  ]);
  for (const lines of [first, next]) {
    assert.deepEqual(lines.filter(l => l.kind === 'return'), original.lines.filter(l => l.kind === 'return'));
    for (const l of lines.filter(l => l.kind !== 'return')) {
      assert.equal(l.routeId, route.id);
      assert.equal(l.part, 0);
      assert.deepEqual(l.points, Array.from(l.points, (_, i) => xy(l.first + i)));
    }
  }
  assert.deepEqual(walk, original);
});

test('a gap stays blank and landmark guidance resumes from the first point after it', () => {
  const crossing = {id: 'walk-gap', parts: [{points: [xyz(0), xyz(1)]}, {points: [xyz(4), xyz(5), xyz(6)]}],
    guide: {labels: [], levels: ['山脚', '高台'], steps: [
      [0, 0, 0, '山脚'], [0, 1, 0, '跳跃', '', '', '', '衔接'], [1, 0, 1, '落点'], [1, 2, 1, '高台'],
    ]}};
  const walk = walkView(crossing, {origin, site});
  const confirmed = walk.steps[1].anchor;
  assert.deepEqual(active(draw(walk, confirmed, 'each')), []);
  const onward = draw(walk, confirmed, 'landmarks');
  assert.deepEqual(onward.map(l => [l.kind, l.part, l.points]), [
    ['walk', 0, [xy(0), xy(1)]], ['active', 1, [xy(4), xy(5), xy(6)]],
  ]);
});

test('travel and an earlier route with the same part number cannot move the current arrow', () => {
  const plan = {parts: [
    {section: {kind: 'walk'}, trace: {...route, id: 'walk-previous'}, origin, arrival: site},
    {section: {kind: 'travel', ref: {routeId: 'grace-transfer'}}, origin, arrival: site},
    {section: {kind: 'walk'}, trace: route, origin},
  ]};
  const walk = pathView(plan, {site, featured});
  assert.deepEqual(walk.markers, view().markers);
  const confirmed = walk.steps.find(s => s.routeId === route.id && s.pointId === 1).anchor;
  assert.deepEqual(active(draw(walk, confirmed, 'each')).map(l => [l.routeId, l.points]), [
    [route.id, [xy(1), xy(2)]], [route.id, [xy(2), xy(3)]],
  ]);
});
