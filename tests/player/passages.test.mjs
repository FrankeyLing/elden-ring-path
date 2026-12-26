import assert from 'node:assert/strict';
import test from 'node:test';
import {gateFor} from '../../core/dist/journey/index.js';
import {routeGrant} from '../../player/platform/passages.js';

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
