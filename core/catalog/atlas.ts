import type {Layer} from './schema.js';

type Sheet = readonly [string, number, number, number, number];

// Pins and route segments share one crop per sheet. Match only the original, uncorrected offsets.
// 同一张图上的标记和路线共用一个裁切原点。仅匹配尚未修正的原始偏移。
export function atlasOffset(layer: Layer, sheet: Sheet, _x: number, _y: number): [number, number] {
  const [file, width, height, dx, dy] = sheet;
  const path = file.replace(/^\/assets\/maps\//, '');
  if (layer === 'M01' && path === 'underworld-readable-atlas/underground-native-runtime.webp' &&
      width === 6400 && height === 6912 && dx === -512 && dy === -2048) return [dx, -1536];
  if (layer === 'M10' && path === 'elden-ring-game-snapshot-review/tiles/M10/map-runtime.webp' &&
      width === 5120 && height === 6144 && dx === -2816 && dy === -2560) return [dx, -1792];
  return [dx, dy];
}
