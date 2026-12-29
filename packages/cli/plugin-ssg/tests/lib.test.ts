import type { ServerRoute as ModernRoute } from '@modern-js/types';
import fs from 'fs';
import path from 'path';
import { makeRoute } from '../src/libs/make';
import { exist, replaceRoute } from '../src/libs/replace';

describe('test functional function', () => {
  it('should check route exist correctly', () => {
    const pageRoutes: ModernRoute[] = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'material/lib.route.json'), 'utf-8'),
    ).routes;
    const testRoutes = [
      {
        urlPath: '/lib/entry',
        entryName: 'entry',
        result: 0,
      },
      {
        urlPath: '/lib/home',
        entryName: 'home1',
        result: -1,
      },
      {
        urlPath: '/lib/home1',
        entryName: 'home',
        result: -1,
      },
      {
        urlPath: '/lib/user',
        entryName: 'mobile',
        result: 2,
      },
      {
        urlPath: '/lib/user',
        entryName: 'pc',
        result: 3,
      },
    ];
    testRoutes.forEach(route => {
      expect(exist({ ...route, entryPath: '' }, pageRoutes)).toBe(route.result);
    });
  });

  it('defaults empty normalized URLs to root only when generating routes', () => {
    const empty = { urlPath: '', entryPath: 'index.html' };
    const root = { ...empty, urlPath: '/' };
    const doubled = { ...empty, urlPath: '//' };

    expect(makeRoute(empty, '').urlPath).toBe('/');
    expect(makeRoute(root, { url: '/' }).urlPath).toBe('/');
    expect(exist(doubled, [root, empty])).toBe(1);
    expect(exist(root, [doubled, empty])).toBe(-1);
  });

  it('replaces only the matching entry across equivalent path separators', () => {
    const mobile = {
      entryName: 'mobile',
      entryPath: 'html/mobile/index.html',
      urlPath: '\\lib\\user\\',
    };
    const pc = { ...mobile, entryName: 'pc', entryPath: 'html/pc/index.html' };
    const rendered = makeRoute({ ...mobile, urlPath: '/lib/' }, '//user/');

    expect(rendered.urlPath).toBe('/lib/user');
    expect(exist(rendered, [pc, mobile])).toBe(1);
    expect(replaceRoute([rendered], [{ ...pc }, { ...mobile }])).toEqual([
      pc,
      {
        ...mobile,
        urlPath: '/lib/user',
        entryPath: 'html/mobile/user',
        isSSG: true,
        isSSR: false,
        hydrate: true,
      },
    ]);
  });

  it('should replace route correctly', () => {
    const material = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, 'material/replace.route.json'),
        'utf-8',
      ),
    );

    const { origin, ssg, final } = material;
    const result = replaceRoute(ssg, origin);

    expect(result).toEqual(
      final.map((route: ModernRoute) =>
        route.isSSG === true ? { ...route, isSSR: false } : route,
      ),
    );
  });

  it('keeps the original path and strips render-only headers without an output override', () => {
    const news = { urlPath: '/news', entryPath: 'news.html' };
    const about = { urlPath: '/about', entryPath: 'about.html' };
    expect(
      replaceRoute(
        [
          { ...news, headers: { lang: 'en' } },
          { ...about, output: '' },
        ],
        [],
      ),
    ).toEqual([
      { ...news, isSSG: true, isSSR: false },
      { ...about, isSSG: true, isSSR: false },
    ]);
  });

  const baseRoute: ModernRoute = {
    urlPath: '/foo',
    isSPA: true,
    isSSR: false,
    entryName: 'foo',
    isApi: false,
    bundle: '',
    entryPath: 'html/foo/index.html',
  };

  it.each(['posix', 'win32'] as const)(
    'generates slash-separated route outputs from %s paths',
    platform => {
      const paths = path[platform];
      const base = {
        ...baseRoute,
        entryPath: paths.normalize(baseRoute.entryPath),
      };
      for (const route of ['/baz', { url: '/baz' }]) {
        expect(makeRoute(base, route)).toMatchObject({
          output: 'html/foo/baz',
          urlPath: '/foo/baz',
        });
      }
      const custom = makeRoute(base, {
        url: '/baz',
        output: paths.normalize('html/baz.html'),
      });
      expect(custom.output).toBe('html/baz.html');
    },
  );

  it('lets route headers override the entry defaults', () => {
    const headers = { ua: 'mobile' };
    expect(makeRoute(baseRoute, { url: '/baz' }, headers).headers).toEqual({
      ua: 'mobile',
    });
    const custom = makeRoute(
      baseRoute,
      { url: '/baz', headers: { ua: 'pc' } },
      headers,
    );
    expect(custom.headers).toEqual({ ua: 'pc' });
  });
});
