import { check, digest, isDigest, object, parse, ResourceError, unpack, verify, } from './bytes.js';
import { adjacentSize, readAdjacent } from './nearby.js';
export { digest, isDigest, ResourceError, webSource } from './bytes.js';
const readerVersion = 1;
const fileLimit = 64 * 1024 * 1024;
const maxTableReads = 6;
const packLimit = 8 * 1024 * 1024;
const encoder = new TextEncoder();
function positive(value, max = fileLimit) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
}
function file(value, name) {
    const { sha256, size } = object(value, name);
    check(isDigest(sha256) && positive(size), name);
    return { sha256, size };
}
function label(value, name) {
    check(typeof value === 'string' && value.trim().length > 0, name);
    return value;
}
// Each open edition owns its own entries. Only verified, fully decoded content may enter a cache.
// 每一版单独缓存，内容全部解码并校验通过后才能写入。
function byteCache(budget) {
    const entries = new Map();
    let used = 0;
    return {
        get(key) {
            const entry = entries.get(key);
            if (!entry)
                return;
            entries.delete(key);
            entries.set(key, entry);
            return entry.data;
        },
        put(key, data, size) {
            if (size > budget || entries.has(key))
                return;
            while (used + size > budget) {
                const [first, entry] = entries.entries().next().value;
                used -= entry.size;
                entries.delete(first);
            }
            entries.set(key, { data, size });
            used += size;
        },
    };
}
export async function openEdition(source, expected, signal) {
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
    const resources = new Map();
    for (const [name, value] of Object.entries(object(data.resources, 'resources'))) {
        check(/^[\w.-]+(?:\/[\w.-]+)*$/.test(name) && !name.split('/').some(k => k === '.' || k === '..'), name);
        const ref = file(value, name);
        const { unpacked, codec } = object(value, name);
        if (codec === undefined && unpacked === undefined)
            resources.set(name, ref);
        else {
            check(codec === 'gzip' && positive(unpacked), 'Invalid resource compression');
            resources.set(name, { ...ref, unpacked });
        }
    }
    check(resources.size > 0, 'Empty resource directory');
    async function read(ref, signal) {
        signal?.throwIfAborted();
        const path = `objects/${ref.sha256}.bin`;
        const content = await source(path, ref.size, signal);
        await verify(content, ref, path);
        signal?.throwIfAborted();
        return content;
    }
    async function resource(name, signal) {
        const ref = resources.get(name);
        if (!ref)
            throw new ResourceError('missing', name);
        const bytes = await read(ref, signal);
        if (!ref.unpacked)
            return bytes;
        const content = await unpack(bytes, ref.unpacked);
        signal?.throwIfAborted();
        return content;
    }
    async function registry(name, signal) {
        const value = parse(await resource(name, signal), name);
        check(value.snapshotId === version.snapshotId, name);
        if (name !== 'walk-index')
            check(value.rulesVersion === version.rulesVersion, name);
        return value;
    }
    const tableLimit = 6 * 1024 * 1024;
    const tables = byteCache(tableLimit);
    const packs = byteCache(packLimit);
    function tableSize(name) {
        const ref = resources.get(name);
        return ref?.unpacked ?? ref?.size ?? 0;
    }
    async function table(name, signal) {
        signal?.throwIfAborted();
        const saved = tables.get(name);
        if (saved)
            return saved;
        const bytes = await resource(name, signal);
        signal?.throwIfAborted();
        const data = parse(bytes, name);
        tables.put(name, data, bytes.byteLength);
        return data;
    }
    const prefixFor = async (id) => (await digest(encoder.encode(id))).slice(0, 2);
    // Keep both tables in the existing cache while visiting each origin pack once per batch.
    // 在现有缓存装得下的范围内合并索引和接续表，同一起点的分包每批只读一次。
    async function* routeOrder(ids, signal, mode = 'routes') {
        const buckets = new Map();
        for (const id of ids) {
            signal?.throwIfAborted();
            const prefix = await prefixFor(id);
            const group = buckets.get(prefix) ?? [];
            group.push(id);
            buckets.set(prefix, group);
        }
        let bytes = 0;
        const batch = [];
        async function* drain() {
            const order = new Map();
            // Fetch independent tables together, then visit packs in stable order regardless of latency.
            // 同批索引和接续表可并行读取。按原顺序合并分包，避免响应先后改变选路。
            for (let i = 0; i < batch.length; i += maxTableReads) {
                const group = batch.slice(i, i + maxTableReads);
                const entries = await Promise.all(group.map(async ({ name, ids }) => ({ ids, data: await table(name, signal) })));
                for (const { ids, data } of entries) {
                    if (!ids)
                        continue;
                    for (const id of ids) {
                        const key = file(object(data[id], id).pack, id).sha256;
                        const rows = order.get(key) ?? [];
                        rows.push(id);
                        order.set(key, rows);
                    }
                }
            }
            for (const rows of order.values())
                for (const id of rows) {
                    signal?.throwIfAborted();
                    yield id;
                }
            batch.length = 0;
            bytes = 0;
        }
        for (const prefix of [...buckets.keys()].sort()) {
            const index = 'routes/' + prefix;
            const proof = 'connections/' + prefix;
            const size = tableSize(index) + tableSize(proof);
            if (bytes + size > tableLimit)
                yield* drain();
            batch.push({ name: index, ids: buckets.get(prefix) });
            if (mode === 'tracks')
                batch.push({ name: proof });
            bytes += size;
        }
        yield* drain();
    }
    async function routeEntry(id, origin, signal) {
        signal?.throwIfAborted();
        check(/^[a-z][a-z0-9_-]{0,127}$/.test(id) && !!origin, 'Invalid route request');
        const prefix = await prefixFor(id);
        const bucket = await table('routes/' + prefix, signal);
        if (!Object.hasOwn(bucket, id))
            throw new ResourceError('missing', id);
        const entry = object(bucket[id], id);
        check(entry.origin === origin, id);
        return { entry, prefix };
    }
    async function connection(id, origin, signal) {
        const { entry, prefix } = await routeEntry(id, origin, signal);
        const proofs = await table('connections/' + prefix, signal);
        if (!Object.hasOwn(proofs, id))
            throw new ResourceError('missing', id);
        const proof = object(proofs[id], id);
        check(proof.routeId === id && isDigest(proof.digest) && proof.digest === entry.sha256, id);
        return structuredClone(proof);
    }
    async function route(id, origin, signal, nearby) {
        const { entry } = await routeEntry(id, origin, signal);
        const { offset, unpacked } = entry;
        const pack = file(entry.pack, id);
        const part = file(entry, id);
        check(positive(unpacked, packLimit) && pack.size <= packLimit
            && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
            && offset + part.size <= unpacked, id);
        const { extra, directory } = adjacentSize(entry.adjacent, packLimit - unpacked);
        const cached = packs.get(pack.sha256);
        const content = cached?.content ?? await unpack(await read(pack, signal), unpacked + extra);
        signal?.throwIfAborted();
        check((!cached || cached.ref.size === pack.size) && content.length === unpacked + extra, id);
        const slice = content.subarray(offset, offset + part.size);
        await verify(slice, part, id);
        signal?.throwIfAborted();
        const value = parse(slice, id);
        check(value.id === id && value.version === version.snapshotId && Array.isArray(value.parts)
            && value.parts.length > 0 && (value.origin === origin ||
            (value.origin === undefined && !id.startsWith('walk-') && !id.startsWith('grace-'))), id);
        if (nearby && directory) {
            const rows = await readAdjacent(content, directory, unpacked, id, origin, version.snapshotId, signal);
            for (const row of rows)
                nearby.push(row);
        }
        if (!cached)
            packs.put(pack.sha256, { ref: pack, content }, content.byteLength);
        return value;
    }
    const transit = data.transit ?? [];
    check(Array.isArray(transit) && transit.every(k => typeof k === 'string' && /^grace-[a-z0-9_-]+$/.test(k)) &&
        new Set(transit).size === transit.length, 'Invalid local grace crossings');
    const crossings = new Set(transit);
    const hasTransit = (id) => crossings.has(id);
    return Object.freeze({ version, audience: expected.audience, resource, registry, route, connection, routeOrder, hasTransit });
}
