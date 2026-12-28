import {
  renderPreloads,
  renderRouteStages,
} from '../../src/core/resources/html';

const asset = { h: 'https://cdn.example/app.js', a: 'script' } as const;

describe('server-rendered resource stages', () => {
  it('omits disabled crossorigin unless the asset requires integrity', () => {
    expect(renderPreloads([asset], { crossorigin: false })).toBe(
      '<link rel="preload" as="script" href="https://cdn.example/app.js" />',
    );
    expect(
      renderPreloads([{ ...asset, i: 'sha384-test' }], { crossorigin: false }),
    ).toContain(' crossorigin="anonymous" integrity="sha384-test"');
  });

  it('deduplicates overflow chunk zero and applies the same nonce to the link and payload', () => {
    const html = renderRouteStages(
      {
        version: 1,
        routeRule: false,
        budget: { requests: 1, size: 10 },
        routes: {
          home: {
            s: { visible: [0] },
            declared: [
              { id: 1, files: [{ ...asset, b: 10 }] },
              { id: 0, files: [{ h: '/next.js', a: 'script', b: 5 }] },
            ],
          },
        },
      },
      ['home'],
      {
        mode: 'string',
        loadedUrls: new Set(),
        nonce: 'a"b',
        crossorigin: true,
      },
    );
    expect(html).toBe(
      '<link rel="preload" as="script" href="https://cdn.example/app.js" crossorigin="anonymous" nonce="a&quot;b" />' +
        '<script nonce="a&quot;b">(self.__MODERN_RS__=self.__MODERN_RS__||[]).push({"s":{"visible":[0]}})</script>',
    );
  });
});
