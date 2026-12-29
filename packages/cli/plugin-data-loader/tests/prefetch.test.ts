import { createActionRequest, createRequest } from '../src/cli/createRequest';
import { handleRequest } from '../src/runtime';

type HandleRequestOptions = Parameters<typeof handleRequest>[0];

const load = (
  loader: () => unknown,
  init: RequestInit = { headers: { 'Sec-Purpose': 'prefetch' } },
) =>
  handleRequest({
    request: new Request('http://localhost/user?__loader=user', init),
    serverRoutes: [{ urlPath: '/', entryName: 'main', entryPath: '' }],
    routes: [
      {
        type: 'nested',
        origin: 'config',
        id: 'user',
        path: '/user',
        loader,
        action: loader,
      },
    ],
    context: { loaderContext: new Map() },
  } as unknown as HandleRequestOptions) as Promise<Response>;

describe('loader responses to a prefetch', () => {
  it('may be used by the next navigation of the same session', async () => {
    const { headers } = await load(() => ({ name: 'modern' }));
    expect(headers.get('cache-control')).toBe('private, max-age=10');
    expect(headers.get('vary')).toContain('Cookie');
    expect(headers.has('x-modernjs-prefetch')).toBe(true);
  });

  it('keep the caching a loader chose itself', async () => {
    const { headers } = await load(() =>
      Response.json({}, { headers: { 'Cache-Control': 'no-store' } }),
    );
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.has('x-modernjs-prefetch')).toBe(false);
  });

  it.each([
    ['a navigation', () => ({}), {}],
    [
      'an action',
      () => ({}),
      { method: 'POST', headers: { 'Sec-Purpose': 'prefetch' } },
    ],
    [
      'a failed loader',
      () => {
        throw new Error('failed');
      },
      undefined,
    ],
    ['an error response', () => new Response('', { status: 503 }), undefined],
  ])('are not cached for %s', async (_, loader, init) => {
    const { headers } = await load(loader, init as RequestInit | undefined);
    expect(headers.get('cache-control')).toBeNull();
  });
});

describe('loader requests after a prefetch', () => {
  const requests: Array<{ url: string; cache: RequestCache | undefined }> = [];
  let now = 0;
  const route = (path: string) => ({
    params: {},
    request: new Request(`http://localhost${path}`),
  });

  beforeEach(() => {
    // Every test starts long after the previous one.
    now += 1_000_000;
    requests.length = 0;
    rstest.spyOn(performance, 'now').mockImplementation(() => now);
    rstest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      requests.push({ url: String(url), cache: init?.cache });
      return Response.json(
        {},
        {
          headers:
            init?.cache === 'default' && String(url).includes('prefetched')
              ? { 'X-Modernjs-Prefetch': '1' }
              : {},
        },
      );
    });
  });

  afterEach(() => {
    rstest.restoreAllMocks();
  });

  const cacheModes = () => requests.map(({ cache }) => cache);

  it('use prefetched data once, then ask the server until it has expired', async () => {
    const loader = createRequest('page');
    await loader(route('/prefetched'));
    await loader(route('/prefetched'));
    await loader(route('/prefetched?other'));
    now += 10_000;
    await loader(route('/prefetched'));
    expect(cacheModes()).toEqual(['default', 'reload', 'default', 'default']);
  });

  it('ask the server for everything after an action, also a failed one', async () => {
    const loader = createRequest('page');
    const action = createActionRequest('page');
    const submit = () =>
      action({
        params: {},
        request: new Request('http://localhost/prefetched', {
          method: 'POST',
          body: new URLSearchParams({ a: '1' }),
        }),
      });

    await submit();
    await loader(route('/prefetched/a'));
    now += 10_000;
    await loader(route('/prefetched/b'));
    rstest
      .mocked(globalThis.fetch)
      .mockRejectedValueOnce(new TypeError('network'));
    await expect(submit()).rejects.toThrow('network');
    await loader(route('/prefetched/c'));
    expect(cacheModes().slice(1)).toEqual(['reload', 'default', 'reload']);
  });

  it('leave data alone that was not prefetched', async () => {
    const loader = createRequest('page');
    await loader(route('/plain'));
    await loader(route('/plain'));
    expect(cacheModes()).toEqual(['default', 'default']);
  });
});
