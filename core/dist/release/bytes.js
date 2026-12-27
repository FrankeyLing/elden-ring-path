export class ResourceError extends Error {
    code;
    constructor(code, detail) {
        super(detail);
        this.code = code;
        this.name = 'ResourceError';
    }
}
export function check(ok, detail) {
    if (!ok)
        throw new ResourceError('damaged', detail);
}
export function isDigest(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
export async function digest(bytes) {
    const output = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(output, b => b.toString(16).padStart(2, '0')).join('');
}
export async function verify(bytes, ref, name) {
    check(bytes.length === ref.size && await digest(bytes) === ref.sha256, name);
}
// Enforce the bound while reading, before allocating a single contiguous result.
// 读取过程中就核对大小，避免先为异常响应分配整块内存。
async function bounded(stream, limit) {
    const input = stream.getReader();
    const chunks = [];
    let length = 0;
    try {
        while (true) {
            const { done, value } = await input.read();
            if (done)
                break;
            length += value.length;
            check(length <= limit, 'Resource exceeds declared size');
            chunks.push(value);
        }
    }
    catch (error) {
        await input.cancel(error).catch(() => undefined);
        throw error;
    }
    finally {
        input.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}
export function webSource(base) {
    const root = new URL(base.href);
    check(['https:', 'http:'].includes(root.protocol) && root.pathname.endsWith('/') &&
        !root.username && !root.password && !root.search && !root.hash, 'Invalid resource root');
    return async (path, limit, signal) => {
        const url = new URL(path, root);
        check(url.href.startsWith(root.href), 'Resource outside selected version');
        const response = await fetch(url, {
            credentials: 'omit', redirect: 'error', signal: signal ?? null, referrerPolicy: 'no-referrer',
        });
        if (!response.ok || !response.body)
            throw new ResourceError('missing', path);
        return bounded(response.body, limit);
    };
}
export async function unpack(bytes, size) {
    try {
        const decoded = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        const result = await bounded(decoded, size);
        check(result.length === size, 'Wrong decompressed length');
        return result;
    }
    catch (error) {
        if (error instanceof ResourceError)
            throw error;
        throw new ResourceError('damaged', 'Cannot decompress resource');
    }
}
const decoder = new TextDecoder('utf-8', { fatal: true });
export function object(value, name) {
    check(!!value && typeof value === 'object' && !Array.isArray(value), name);
    return value;
}
export function parse(bytes, name) {
    try {
        return object(JSON.parse(decoder.decode(bytes)), name);
    }
    catch {
        throw new ResourceError('damaged', name);
    }
}
