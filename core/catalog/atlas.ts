import type {Layer} from './schema.js';

type Sheet = readonly [string, number, number, number, number];

// Locate the patch on the original sheet before applying the display offset.
// 按原图坐标找出拼接区块，再计算它在显示图上的偏移。
export function atlasOffset(layer: Layer, sheet: Sheet, x: number, y: number): [number, number] {
  const [file, width, height, dx, dy] = sheet;
  const shifted = layer === 'M01' && width === 6400 && height === 6912 && dx === -512 && dy === -2048 &&
    file.endsWith('underworld-readable-atlas/underground-native-runtime.webp') &&
    x >= 1650 && x <= 2850 && y >= 4050 && y <= 4990;
  return [dx, shifted ? dy + 512 : dy];
}
