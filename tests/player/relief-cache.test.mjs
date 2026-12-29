import assert from 'node:assert/strict';
import test from 'node:test';
import {reliefCache} from '../../player/map/relief-cache.js';

test('prefetch warms the center, then loads all visible sheets and reuses them after a zoom out', async t => {
  const calls = [], tiles = Array.from({length: 90}, (_, i) => ({sha256: String(i), size: 1024}));
  const original = globalThis.Worker;
  t.after(() => {
    if (original) globalThis.Worker = original;
    else delete globalThis.Worker;
  });
  globalThis.Worker = class {
    postMessage({key}) {
      if (key) this.onmessage({data: {ready: key}});
    }
    terminate() {}
  };
  const cache = reliefCache(async (action, key) => {
    assert.equal(action, 'terrain');
    calls.push(key);
    return new Uint8Array(1);
  }, () => {}, assert.fail, assert.fail);
  t.after(() => cache.destroy());

  async function fill(prefetch) {
    for (let i = 0; i <= tiles.length; i++) {
      const before = calls.length;
      const visible = cache.visible(tiles, prefetch);
      assert(calls.length - before <= 5);
      if (before === calls.length) return visible;
      await Promise.resolve();
    }
    assert.fail('The same view never finished loading');
  }
  assert.deepEqual(await fill(true), tiles.slice(0, 12));
  assert.equal(calls.length, 12);
  assert.deepEqual(await fill(false), tiles);
  await fill(true);
  assert.deepEqual(await fill(false), tiles);
  assert.deepEqual(calls, tiles.map(t => t.sha256));
});
