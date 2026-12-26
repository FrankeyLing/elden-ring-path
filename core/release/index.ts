import {
  check, digest, isDigest, object, parse, ResourceError, unpack, verify,
  type Bytes, type FileRef, type Source,
} from './bytes.js';

export { digest, isDigest, ResourceError, webSource, type Bytes, type FileRef, type Source } from './bytes.js';

const readerVersion = 1;
const fileLimit = 64 * 1024 * 1024;
const packLimit = 8 * 1024 * 1024;
const encoder = new TextEncoder();

export type Edition = Readonly<{
  manifest: FileRef;
  programVersion: string;
  audience: 'internal' | 'public';
}>;

function positive(value: unknown, max = fileLimit): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function file(value: unknown, name: string): FileRef {
  const { sha256, size } = object(value, name);
  check(isDigest(sha256) && positive(size), name);
  return { sha256, size };
}

function label(value: unknown, name: string): string {
  check(typeof value === 'string' && value.trim().length > 0, name);
  return value;
}

export async function openEdition(source: Source, expected: Edition, signal?: AbortSignal) {
  const manifest = file(expected.manifest, 'manifest');
  check(manifest.size <= 1024 * 1024, 'Manifest too large');
  const bytes = await source('manifest.json', manifest.size, signal);
  await verify(bytes, manifest, 'manifest');
  const data = parse(bytes, 'manifest');
  if (data.formatVersion !== readerVersion || !positive(data.minReaderVersion, readerVersion)
      || data.programVersion !== expected.programVersion) {
    throw new ResourceError('incompatible', 'Unsupported program or data version');
  }
  if (!['public', 'internal'].includes(expected.audience) || data.audience !== expected.audience)
    throw new ResourceError('restricted', 'Wrong distribution scope');
  check(isDigest(data.snapshotId), 'Invalid snapshot');
  const version = Object.freeze({
    manifest: manifest.sha256, snapshotId: data.snapshotId, rulesVersion: label(data.rulesVersion, 'rulesVersion'),
    programVersion: label(data.programVersion, 'programVersion'), toolVersion: label(data.toolVersion, 'toolVersion'),
  });
  const resources = new Map<string, FileRef & {unpacked?: number}>();
  for (const [name, value] of Object.entries(object(data.resources, 'resources'))) {
    check(/^[\w.-]+(?:\/[\w.-]+)*$/.test(name) && !name.split('/').some(k => k === '.' || k === '..'), name);
    const ref = file(value, name);
    const {unpacked, codec} = object(value, name);
    if (codec === undefined && unpacked === undefined) resources.set(name, ref);
    else {
      check(codec === 'gzip' && positive(unpacked), 'Invalid resource compression');
      resources.set(name, {...ref, unpacked});
    }
  }
  check(resources.size > 0, 'Empty resource directory');

  async function read(ref: FileRef, signal?: AbortSignal): Promise<Bytes> {
    signal?.throwIfAborted();
    const path = `objects/${ref.sha256}.bin`;
    const content = await source(path, ref.size, signal);
    await verify(content, ref, path);
    signal?.throwIfAborted();
    return content;
  }

  async function resource(name: string, signal?: AbortSignal): Promise<Bytes> {
    const ref = resources.get(name);
    if (!ref) throw new ResourceError('missing', name);
    const bytes = await read(ref, signal);
    if (!ref.unpacked) return bytes;
    const content = await unpack(bytes, ref.unpacked);
    signal?.throwIfAborted();
    return content;
  }

  async function registry(name: string, signal?: AbortSignal) {
    const value = parse(await resource(name, signal), name);
    check(value.snapshotId === version.snapshotId, name);
    if (name !== 'walk-index') check(value.rulesVersion === version.rulesVersion, name);
    return value;
  }

  // Each open version owns its cache. A failed or cancelled fetch leaves no entry.
  // 缓存只属于打开的版本。读取失败或取消时不写入缓存。
  const budget = 6 * 1024 * 1024;
  const tables = new Map<string, {data: Record<string, unknown>; size: number}>();
  let cached = 0;
  let lastPack: { ref: FileRef; content: Bytes } | undefined;

  async function table(name: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const saved = tables.get(name);
    if (saved) {
      tables.delete(name);
      tables.set(name, saved);
      return saved.data;
    }
    const bytes = await resource(name, signal);
    signal?.throwIfAborted();
    const data = parse(bytes, name);
    const size = bytes.byteLength;
    if (size > budget || tables.has(name)) return data;
    while (cached + size > budget) {
      const [key, entry] = tables.entries().next().value!;
      cached -= entry.size;
      tables.delete(key);
    }
    tables.set(name, {data, size});
    cached += size;
    return data;
  }

  async function routeEntry(id: string, origin: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    check(/^[a-z][a-z0-9_-]{0,127}$/.test(id) && !!origin, 'Invalid route request');
    const prefix = (await digest(encoder.encode(id))).slice(0, 2);
    const bucket = await table('routes/' + prefix, signal);
    if (!Object.hasOwn(bucket, id)) throw new ResourceError('missing', id);
    const entry = object(bucket[id], id);
    check(entry.origin === origin, id);
    return {entry, prefix};
  }

  async function connection(id: string, origin: string, signal?: AbortSignal) {
    const {entry, prefix} = await routeEntry(id, origin, signal);
    const proofs = await table('connections/' + prefix, signal);
    if (!Object.hasOwn(proofs, id)) throw new ResourceError('missing', id);
    const proof = object(proofs[id], id);
    check(proof.routeId === id && isDigest(proof.digest) && proof.digest === entry.sha256, id);
    return structuredClone(proof);
  }

  async function route(id: string, origin: string, signal?: AbortSignal) {
    const {entry} = await routeEntry(id, origin, signal);
    const { offset, unpacked } = entry;
    const pack = file(entry.pack, id);
    const part = file(entry, id);
    check(positive(unpacked, packLimit) && pack.size <= packLimit
      && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
      && offset + part.size <= unpacked, id);
    if (lastPack?.ref.sha256 !== pack.sha256) {
      const content = await unpack(await read(pack, signal), unpacked);
      signal?.throwIfAborted();
      lastPack = { ref: pack, content };
    }
    check(lastPack.ref.size === pack.size && lastPack.content.length === unpacked, id);
    const slice = lastPack.content.subarray(offset, offset + part.size);
    await verify(slice, part, id);
    signal?.throwIfAborted();
    const value = parse(slice, id);
    check(value.id === id && value.version === version.snapshotId && Array.isArray(value.parts)
      && value.parts.length > 0 && (value.origin === origin ||
        (value.origin === undefined && !id.startsWith('walk-') && !id.startsWith('grace-'))), id);
    return value;
  }

  return Object.freeze({ version, audience: expected.audience, resource, registry, route, connection });
}

export type OpenEdition = Awaited<ReturnType<typeof openEdition>>;
