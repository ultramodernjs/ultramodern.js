import type { HonoRequest } from '../../../types';

const CHUNK_SIZE = 64 * 1024;

const RANGE_REGEX = /^bytes=(\d*)-(\d*)$/i;

/**
 * Resolve the `Range` header to a `[start, end)` slice of a representation.
 * Undefined means the full body: no range, a malformed or multi-part one, or
 * `If-Range`, which needs a strong validator while static files have weak ones.
 */
export function parseByteRange(
  req: HonoRequest,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | undefined {
  const header = req.header('Range');
  if (
    header == null ||
    header === '' ||
    req.method !== 'GET' ||
    Boolean(req.header('If-Range'))
  ) {
    return undefined;
  }
  const [, first, last] = RANGE_REGEX.exec(header.trim()) || [];
  const hasFirst = Boolean(first);
  const hasLast = Boolean(last);
  if (!hasFirst && !hasLast) {
    return undefined;
  }
  if (hasFirst && hasLast && Number(first) > Number(last)) {
    return undefined;
  }
  // `bytes=-500` is the last 500 bytes.
  const start = hasFirst ? Number(first) : Math.max(0, size - Number(last));
  const end = hasFirst && hasLast ? Math.min(Number(last) + 1, size) : size;
  return start < end ? { start, end } : 'unsatisfiable';
}

/**
 * Send a large file as chunks that are copied when the client is ready for
 * them. `new Response(bytes)` copies all bytes up front and keeps the copy
 * until the slowest client has read it.
 */
export function createStaticBody(data: Buffer) {
  // Hono does not accept Buffer<ArrayBufferLike>; retain native view conversion.
  const bytes = new Uint8Array(
    data.buffer as ArrayBuffer,
    data.byteOffset,
    data.byteLength,
  );
  if (bytes.byteLength <= CHUNK_SIZE) {
    return bytes;
  }
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      type: 'bytes',
      pull(controller) {
        // A copy, since a byte stream detaches the buffer it is given.
        const chunk = bytes.slice(offset, offset + CHUNK_SIZE);
        offset += chunk.byteLength;
        controller.enqueue(chunk);
        if (offset >= bytes.byteLength) {
          controller.close();
        }
      },
    },
    { highWaterMark: 0 },
  );
}
