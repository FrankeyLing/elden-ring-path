import assert from 'node:assert/strict';
import test from 'node:test';
import {gateFor} from '../../core/dist/journey/index.js';
import {passagePrompt, routeGrant} from '../../player/platform/passages.js';
import {previewReasons} from '../../player/platform/sharing.js';

test('lift confirmations distinguish a first descent from a lower landing switch', () => {
  for (const [id, action] of [['gelmir:entrance-lift-used', /从入口乘梯下行/], ['flag:10000514', /从下层启动/]]) {
    const closed = passagePrompt({id, label: '升降机', open: false});
    assert.match(closed.action, action);
    assert.equal(closed.reminder, closed.text);
    assert.match(passagePrompt({id, label: '升降机', open: true}).action, /撤销/);
  }
  assert.match(passagePrompt({id: 'leyndell:pre-ash'}).action, /尚未化灰/);
});

test('opening Wyndham Ruins does not clear the Catacombs seal on a shared route', () => {
  const gaps = [
    {mechanism: {kind: 'wyndhamStatue', flag: 30070570, stoneswordKeys: 1}},
    {mechanism: {kind: 'wyndhamSeal', flag: 30070570}},
  ];
  const opened = new Set(['flag:1038520570']);
  const reasons = () => previewReasons({state: 'ready'}, [{trace: {receipt: {gaps}}}], opened);
  assert.deepEqual(reasons(), ['请核对威达姆地下墓地雕像封印是否已打开。']);
  opened.add('flag:30070570');
  assert.deepEqual(reasons(), []);
});

test('a gate cost must not hide a key pickup or a second kind of key', () => {
  const {key} = gateFor({mechanism: {kind: 'stonesword_seal', flag: 18000570, stoneswordKeys: 2}});
  const portal = {itemId: 'item_imbued_sword_key'};
  const cost = '若入口尚未开启，需要两把石剑钥匙。';
  const pickup = '拾取一把石剑钥匙。';
  const hint = '请用一把魔石剑钥匙。';
  const needs = [key, portal];
  const detail = {
    grant: {notice: cost + '避开战车。', equipment: needs, action: cost + pickup,
      requirements: [cost, hint], details: {needs}},
    reward: {action: pickup, needs},
  };
  const {grant, reward} = routeGrant(detail, [key]);
  assert.equal(grant.notice, '避开战车。');
  assert.deepEqual(grant.requirements, [hint]);
  assert.equal(grant.action, pickup);
  assert.equal(reward.action, pickup);
  assert.deepEqual(grant.equipment, [portal]);
  assert.deepEqual(grant.details.needs, [portal]);
  assert.deepEqual(reward.needs, [portal]);
  assert.equal(routeGrant(detail, []).grant.action, cost + pickup);
});
