import assert from 'node:assert/strict';
import test from 'node:test';
import {fadeAt, heightOptions, localSheet, routeRelief, sheetsFor} from '../../player/map/sheets.js';

const grave = {layer: 'M00', kind: 'scene', variant: 'base', id: 'grave',
  frame: [24, 29], bounds: [11, 20, 90, 95], height: [20, 95]};
const outside = {...grave, kind: 'outside', id: 'm60_45_36_00'};
const crater = {...outside, id: 'm60_45_36_10', variant: 'alternate'};

test('One reversible ramp follows the scale of the original bitmap', () => {
  assert.equal(fadeAt(.85), 0);
  assert.equal(fadeAt(2.2), 1);
  assert.ok(Math.abs(fadeAt(Math.sqrt(.85 * 2.2)) - .5) < 1e-8);
  for (let n = 1; n <= 300; n++) assert.ok(fadeAt(n / 100) >= fadeAt((n - 1) / 100));
});

test('A dungeon under the pointer only opens for a matching route or grace', () => {
  const tiles = [outside, grave], center = [40, 48];
  assert.equal(localSheet(tiles, {}, center), undefined);
  assert.equal(localSheet(tiles, {scene: 'grave'}, center), grave);
  assert.equal(localSheet(tiles, {scene: 'grave', frame: [-300, 10]}, center), undefined);
  assert.equal(localSheet(tiles, {frame: [24, 29]}, [200, 500]), undefined);
  assert.equal(localSheet(tiles, {frame: [24.04, 29]}, center), grave);
});

test('A crater changes only the matching outdoor sheet', () => {
  const tiles = [outside, grave, crater, {...crater, id: 'm61_44_45_10', layer: 'M10'}];
  for (const state of [undefined, 'intact']) assert.deepEqual(sheetsFor(tiles, 'M00', state), [outside, grave]);
  assert.deepEqual(sheetsFor(tiles, 'M00', 'crater'), [grave, crater]);
  assert.deepEqual(sheetsFor(tiles, 'M10', 'crater'), []);
});

test('Ramps follow parts of the selected route and omit unmeasured heights', () => {
  const step = {frame: grave.frame, point: [30, 31], routeId: 'walk', layer: 'M00', part: 0, height: 84};
  const walk = {steps: [step, {...step, height: 61}, {...step, part: 1, height: 42},
    {...step, part: 2, height: null}, {...step, layer: 'M01', part: 3}, {...step, routeId: 'other', part: 4}]};
  const context = routeRelief(walk, 2, 'M00');
  const options = heightOptions(context, grave, [grave]);
  assert.deepEqual(options.map(o => o.id), ['follow', 'all', 'leg-0', 'leg-1']);
  assert.deepEqual([options[0].low, options[0].high], [36, 48]);
  assert.deepEqual([options[2].low, options[2].high], [61, 84]);
  assert.equal(heightOptions(routeRelief(walk, null, 'M00'), grave, [grave])[0].id, 'all');
  assert.equal(heightOptions(context, undefined, [outside]).at(-1).name, '高处');
});
