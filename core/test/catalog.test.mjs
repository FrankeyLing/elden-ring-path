import test from 'node:test';
import assert from 'node:assert/strict';
import {createCatalog, nameKey} from '../dist/catalog/index.js';

const snapshot = '7'.repeat(64);
const named = (id, name, kind, aliases = []) => ({id, name, kind, aliases, en: ''});
const position = {layer: 'M00', point: [30, 200]};
const site = (siteId, meters) => ({siteId, claimId: 'award-' + siteId, name: '宝箱', area: '盖利德', position,
  access: {level: 'walk', routeId: 'route-' + siteId, origin: 'church', meters}});
const data = {
  format: 1, snapshotId: snapshot, rulesVersion: 'test', audience: 'internal',
  items: [named('normal', '锻造石【４】', 'item', ['Smithing Stone [4]']),
    named('somber', '失色锻造石【４】', 'item'), named('unavailable', '锻造石【４】', 'item')],
  graces: [{...named('church', '熏火教堂', 'grace'), area: '盖利德', position},
    {...named('other', '熏火教堂', 'grace'), area: '盖利德', position: null}],
  sources: [{sourceId: 'chests', items: ['normal', 'somber'], method: '拾取', title: '宝箱', action: '开箱',
    finish: '领取', requirements: [], sites: [site('north', 116), site('south', 114)], taskClaimId: null}],
  withdrawn: {old: 'chests'},
};
const open = (doc = data) => createCatalog(doc, snapshot, 'internal');

test('normalized grades retain exact and partial matches without merging names', () => {
  const directory = open();
  for (const text of ['锻造石(4)', '锻造石【4】', '锻造石【４】', '锻造石（４）']) {
    const hits = directory.search(text);
    assert.equal(hits.text, text);
    assert.deepEqual(hits.rows.map(h => [h.id, h.rank]), [['normal', 'exact'], ['somber', 'contains']]);
  }
  assert.notEqual(nameKey('锻造石(1)'), nameKey('锻造石(10)'));
  assert.equal(directory.search('Smithing Stone (4)').rows[0].field, 'alias');
  assert.equal(directory.search('锻造石(4)', {}, 1, 1).rows[0].id, 'somber');
  assert.equal(directory.search('锻造石(4)', {method: '商店购买'}).recovered.method, 2);
  assert.equal(directory.search('熏火教堂').total, 2);
  assert.equal(directory.search('熏火教堂', {layer: 'M00'}).total, 1);
});

test('choice, bookmark and map retain one target and its full grant', () => {
  const c = open();
  const options = c.resolve({itemId: 'normal'});
  assert.equal(options.state, 'choose');
  assert.equal(options.candidates[0].site.access.meters, 114);
  assert.deepEqual(c.itemsAt('south'), ['normal', 'somber']);
  const target = c.bookmark('chests~south~normal').value.target;
  assert.deepEqual(target, c.choices('normal')[0].target);
  assert.equal(c.resolve({...target, claimId: 'award-north'}).state, 'missing');
  assert.equal(c.bookmark('chests~old~normal').state, 'withdrawn');
  assert.notEqual(c.choices('normal')[1].target.claimId, target.claimId);
  assert.equal(c.choices('somber')[0].target.claimId, target.claimId);
});

test('reject cross-version, duplicate sites and unknown origins before querying', () => {
  assert.throws(() => open({...data, audience: 'public'}), /audience/);
  assert.throws(() => open({...data, snapshotId: 'a'.repeat(64)}), /snapshot/);
  const copy = structuredClone(data);
  copy.sources[0].sites[1].siteId = 'north';
  assert.throws(() => open(copy), /site/);
  assert.throws(() => open({...data, graces: []}), /access/);
});
