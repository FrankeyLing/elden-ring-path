import {check, isDigest, object, parse, verify, type Bytes} from './bytes.js';

export type Adjacent = {trace: Record<string, unknown>; proof: Record<string, unknown>};

// The manifest authenticates the entire pack, including the optional directory.
// An original route can never overlap that directory or a copied branch.
// 清单校验整个分包，包括可选的支路目录。原轨迹的字节范围不能覆盖目录或附带的支路。
export function adjacentSize(info: unknown, limit: number) {
  if (info === undefined) return {extra: 0, directory: 0};
  check(Array.isArray(info) && info.length === 2, 'Invalid branch directory');
  const [extra, directory] = info;
  check(Number.isSafeInteger(extra) && extra > 0 && extra <= limit &&
    Number.isSafeInteger(directory) && directory > 0 && directory <= extra, 'Invalid branch length');
  return {extra: extra as number, directory: directory as number};
}

export async function readAdjacent(content: Bytes, directory: number, boundary: number,
                                  key: string, origin: string, snapshot: string, signal?: AbortSignal) {
  const end = content.length - directory;
  const index = parse(content.subarray(end), key);
  const keys = object(index.paths, key)[key];
  if (keys === undefined) return [];
  const records = object(index.records, key);
  check(Array.isArray(keys) && keys.length && new Set(keys).size === keys.length, key);
  const rows = await Promise.all(keys.map(async id => {
    check(typeof id === 'string' && /^(walk|grace)-[a-z0-9_-]+$/.test(id) && (id !== key || key.startsWith('grace-')), key);
    const row = records[id];
    check(Array.isArray(row) && row.length === 3, id);
    const [from, size, evidence] = row;
    const proof = object(evidence, id);
    check(Number.isSafeInteger(from) && from >= 0 && Number.isSafeInteger(size) && size > 0 &&
      from + size <= end && (from >= boundary || from + size <= boundary) &&
      proof.routeId === id && isDigest(proof.digest), id);
    const slice = content.subarray(from, from + size);
    await verify(slice, {size, sha256: proof.digest}, id);
    signal?.throwIfAborted();
    const trace = parse(slice, id);
    check(trace.id === id && trace.version === snapshot && trace.origin === origin, id);
    return {trace, proof};
  }));
  return rows;
}
