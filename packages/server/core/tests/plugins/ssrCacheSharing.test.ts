import type { Container } from '@modern-js/types';
import { getCacheResult } from '../../src/plugins/render/ssrCache';
import type { RequestHandlerOptions } from '../../src/types/requestHandler';

const cacheControl = { maxAge: 1_000, staleWhileRevalidate: 1_000 };

function createContainer(): Container {
  const values = new Map<string, string>();
  return {
    get: async key => values.get(key),
    set: async function (key, value) {
      values.set(key, value);
      return this;
    },
    has: async key => values.has(key),
    delete: async key => values.delete(key),
  };
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let page = 0;

/** Visitors of one page whose render takes a moment. */
function createPage(render: (count: number) => Response | Promise<Response>) {
  const url = `http://localhost/shared-${++page}`;
  const container = createContainer();
  let renders = 0;
  return {
    renders: () => renders,
    visit: (init?: RequestInit) =>
      getCacheResult(new Request(url, init), {
        cacheControl,
        container,
        requestHandlerOptions: {
          onError: () => {},
        } as unknown as RequestHandlerOptions,
        requestHandler: async () => {
          const count = ++renders;
          await wait(20);
          return render(count);
        },
      }),
  };
}

const texts = (responses: Response[]) =>
  Promise.all(responses.map(response => response.text()));

const visitors = <T>(count: number, visit: () => Promise<T>) =>
  Promise.all(Array.from({ length: count }, visit));

describe('visitors arriving while a page is rendered into the SSR cache', () => {
  it('share one render when the page is missing', async () => {
    const { visit, renders } = createPage(
      count => new Response(`render-${count}`),
    );

    const bodies = await texts(await visitors(50, () => visit()));

    expect(new Set(bodies)).toEqual(new Set(['render-1']));
    expect(renders()).toBe(1);
  });

  it('start one refresh when the page is stale', async () => {
    let now = Date.now();
    const clock = rstest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { visit, renders } = createPage(
        count => new Response(`render-${count}`),
      );
      await (await visit()).text();
      await expect
        .poll(async () => (await visit()).headers.get('x-render-cache'))
        .toBe('hit');
      now += cacheControl.maxAge + 1;

      const bodies = await texts(await visitors(50, () => visit()));

      expect(new Set(bodies)).toEqual(new Set(['render-1']));
      expect(renders()).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['response header', { 'cache-control': 'private' }, ''],
    ['cookie', { 'set-cookie': 'session=synthetic' }, ''],
    ['page marker', {}, '<meta name="no-ssr-cache">'],
  ])('never share a page made private by its %s', async (_, headers, body) => {
    const { visit, renders } = createPage(
      count => new Response(`${body}render-${count}`, { headers }),
    );

    const bodies = await texts(await visitors(10, () => visit()));
    expect(new Set(bodies).size).toBe(10);
    expect(renders()).toBe(10);
  });

  it('do not queue behind each other for a page known to be private', async () => {
    let running = 0;
    let mostRunning = 0;
    const { visit } = createPage(async count => {
      mostRunning = Math.max(mostRunning, ++running);
      await wait(20);
      running--;
      return new Response(`render-${count}`, { headers: { vary: '*' } });
    });
    await (await visit()).text();

    mostRunning = 0;
    await visitors(10, () => visit());
    expect(mostRunning).toBe(10);
  });

  it('get the page although the visitor who started the render left', async () => {
    const encoder = new TextEncoder();
    const { visit, renders } = createPage(count =>
      count > 1
        ? new Response(`render-${count}`)
        : new Response(
            new ReadableStream({
              start: source => source.enqueue(encoder.encode('shell')),
            }),
          ),
    );
    const leaving = new AbortController();
    await visit({ signal: leaving.signal });
    const others = visitors(10, () => visit());
    await wait(20);
    leaving.abort();

    expect(new Set(await texts(await others))).toEqual(new Set(['render-2']));
    expect(renders()).toBe(2);
  });

  it('do not wait for the connection of the visitor who started the render', async () => {
    const encoder = new TextEncoder();
    let chunks = 0;
    const { visit, renders } = createPage(
      () =>
        new Response(
          new ReadableStream(
            {
              pull(source) {
                source.enqueue(encoder.encode('x'.repeat(1024)));
                if (++chunks === 100) source.close();
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    // The first visitor never reads the response.
    const stalled = await visit();

    const [body] = await texts([await visit()]);
    expect(body).toHaveLength(100 * 1024);
    expect(renders()).toBe(1);
    expect((await stalled.text()).length).toBe(100 * 1024);
  });

  it('render themselves when the shared render fails', async () => {
    const { visit, renders } = createPage(count => {
      if (count === 1) throw new Error('render failed');
      return new Response(`render-${count}`);
    });

    const [first, ...others] = await Promise.allSettled(
      Array.from({ length: 5 }, () => visit()),
    );
    expect(first?.status).toBe('rejected');
    expect(others.every(({ status }) => status === 'fulfilled')).toBe(true);
    expect(renders()).toBeLessThanOrEqual(5);
  });
});
