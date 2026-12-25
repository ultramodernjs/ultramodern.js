import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import { Hono } from 'hono';
import { createStaticMiddleware } from '../../src/adapters/node/plugins/static';

const SIZE = 300 * 1024;
const URL_PATH = '/upload/video.mp4';

describe('static file ranges', () => {
  const content = randomBytes(SIZE);
  let pwd: string;

  beforeAll(async () => {
    pwd = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-range-'));
    await fs.outputFile(path.join(pwd, 'upload/video.mp4'), content);
  });

  afterAll(async () => {
    await fs.remove(pwd);
  });

  const request = async (headers: Record<string, string>, method = 'GET') => {
    const app = new Hono();
    app.use(
      createStaticMiddleware({
        pwd,
        routes: [],
        output: {},
        html: {},
        server: {},
      }) as any,
    );
    const res = await app.request(URL_PATH, { headers, method });
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  };

  it.each([
    ['bytes=0-1023', 0, 1024],
    ['bytes=1000-250000', 1000, 250001],
    ['bytes=307199-', SIZE - 1, SIZE],
    ['bytes=-500', SIZE - 500, SIZE],
    ['bytes=-99999999', 0, SIZE],
    ['bytes=100-99999999', 100, SIZE],
  ])('sends only the requested bytes for %s', async (range, start, end) => {
    const { res, body } = await request({ range });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(
      `bytes ${start}-${end - 1}/${SIZE}`,
    );
    expect(res.headers.get('content-length')).toBe(String(end - start));
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(body.equals(content.subarray(start, end))).toBe(true);
  });

  it.each(['bytes=307200-', 'bytes=-0'])(
    'rejects the unsatisfiable range %s without a cacheable response',
    async range => {
      const { res, body } = await request({ range });
      expect(res.status).toBe(416);
      expect(res.headers.get('content-range')).toBe(`bytes */${SIZE}`);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(body.byteLength).toBe(0);
    },
  );

  it.each([
    [{ range: 'bytes=0-1,5-6' }],
    [{ range: 'bytes=9-1' }],
    [{ range: 'bytes=-' }],
    [{ range: 'items=0-1' }],
    // The file may have changed, and its weak ETag cannot prove otherwise.
    [{ range: 'bytes=0-1', 'if-range': '"any"' }],
    [{}],
  ])('sends the whole file for %o', async headers => {
    const { res, body } = await request(headers as Record<string, string>);
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-range')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(SIZE));
    expect(body.equals(content)).toBe(true);
  });

  it('prefers revalidation over a range, and ignores ranges on HEAD', async () => {
    const { res } = await request({});
    const etag = res.headers.get('etag')!;
    const revalidated = await request({
      range: 'bytes=0-1',
      'if-none-match': etag,
    });
    expect(revalidated.res.status).toBe(304);

    const head = await request({ range: 'bytes=0-1' }, 'HEAD');
    expect(head.res.status).toBe(200);
    expect(head.res.headers.get('content-length')).toBe(String(SIZE));
  });

  it('keeps the cached file intact for later and concurrent readers', async () => {
    const bodies = await Promise.all(
      Array.from({ length: 5 }, async () => (await request({})).body),
    );
    for (const body of bodies) {
      expect(body.equals(content)).toBe(true);
    }
  });
});
