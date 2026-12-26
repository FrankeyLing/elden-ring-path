export type Bytes = Uint8Array<ArrayBuffer>;
export type Source = (path: string, limit: number, signal?: AbortSignal) => Promise<Bytes>;
export type FileRef = Readonly<{ sha256: string; size: number }>;

export class ResourceError extends Error {
  constructor(readonly code: 'missing' | 'damaged' | 'incompatible' | 'restricted', detail: string) {
    super(detail);
    this.name = 'ResourceError';
  }
}

export function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new ResourceError('damaged', detail);
}

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export async function digest(bytes: Bytes): Promise<string> {
  const output = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(output, b => b.toString(16).padStart(2, '0')).join('');
}

export async function verify(bytes: Bytes, ref: FileRef, name: string): Promise<void> {
  check(bytes.length === ref.size && await digest(bytes) === ref.sha256, name);
}

// Enforce the bound while reading, before allocating a single contiguous result.
// 读取过程中就核对大小，避免先为异常响应分配整块内存。
async function bounded(stream: ReadableStream<Uint8Array>, limit: number): Promise<Bytes> {
  const input = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await input.read();
      if (done) break;
      length += value.length;
      check(length <= limit, 'Resource exceeds declared size');
      chunks.push(value);
    }
  } catch (error) {
    await input.cancel(error).catch(() => undefined);
    throw error;
  } finally {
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

export function webSource(base: URL): Source {
  const root = new URL(base.href);
  check(['https:', 'http:'].includes(root.protocol) && root.pathname.endsWith('/') &&
    !root.username && !root.password && !root.search && !root.hash, 'Invalid resource root');
  return async (path, limit, signal) => {
    const url = new URL(path, root);
    check(url.href.startsWith(root.href), 'Resource outside selected version');
    const response = await fetch(url, {
      credentials: 'omit', redirect: 'error', signal: signal ?? null, referrerPolicy: 'no-referrer',
    });
    if (!response.ok || !response.body) throw new ResourceError('missing', path);
    return bounded(response.body, limit);
  };
}

export async function unpack(bytes: Bytes, size: number): Promise<Bytes> {
  try {
    const decoded = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const result = await bounded(decoded, size);
    check(result.length === size, 'Wrong decompressed length');
    return result;
  } catch (error) {
    if (error instanceof ResourceError) throw error;
    throw new ResourceError('damaged', 'Cannot decompress route package');
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true });

export function object(value: unknown, name: string): Record<string, unknown> {
  check(!!value && typeof value === 'object' && !Array.isArray(value), name);
  return value as Record<string, unknown>;
}

export function parse(bytes: Bytes, name: string): Record<string, unknown> {
  try {
    return object(JSON.parse(decoder.decode(bytes)), name);
  } catch {
    throw new ResourceError('damaged', name);
  }
}
