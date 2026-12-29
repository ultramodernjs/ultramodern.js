import { afterEach, describe, expect, rs, test } from '@rstest/core';
import { type BuilderConfig, parseRspackConfig } from '../src';

const parseConfig = (config: BuilderConfig) =>
  parseRspackConfig(config, { cwd: __dirname });

describe('parseRspackConfig', () => {
  afterEach(() => {
    rs.unstubAllEnvs();
  });

  test('merge config', async () => {
    class A {
      a = 1;

      apply() {
        return this.a;
      }
    }

    const config = await parseConfig({
      tools: {
        rspack: {
          plugins: [new A()],
        },
      },
    });

    // @ts-expect-error
    const plugin = config.rsbuildConfig.tools!.rspack!.plugins![0];

    expect(plugin instanceof A).toBeTruthy();
  });

  test('only forwards enumerable own favicons from HTML options', () => {
    class HtmlOptions {
      get favicon(): string {
        throw new Error('inherited favicon was read');
      }
    }
    const hidden = Object.defineProperty({}, 'favicon', {
      get() {
        throw new Error('non-enumerable favicon was read');
      },
    });
    return Promise.all([
      parseConfig({ html: new HtmlOptions() }),
      parseConfig({ html: hidden }),
      parseConfig({ html: { favicon: 'app.ico' } }),
    ]).then(([inherited, nonEnumerable, own]) => {
      expect(inherited.rsbuildConfig.html?.favicon).toBeUndefined();
      expect(nonEnumerable.rsbuildConfig.html?.favicon).toBeUndefined();
      expect(own.rsbuildConfig.html?.favicon).toBe('app.ico');
    });
  });

  test('disableCssModuleExtension distinguishes application styles from dependency styles', async () => {
    const { rsbuildConfig } = await parseConfig({
      output: { disableCssModuleExtension: true },
    });
    const auto = rsbuildConfig.output?.cssModules?.auto;
    if (typeof auto !== 'function') {
      throw new Error('Expected a CSS module filename matcher');
    }
    expect(auto('/app/styles.css', '', '')).toBe(true);
    expect(auto('/app/styles.global.css', '', '')).toBe(false);
    expect(auto('/app/node_modules/pkg/styles.css', '', '')).toBe(false);
    expect(auto('/app/node_modules/pkg/styles.module.css', '', '')).toBe(true);
  });

  test('output.assetsRetry', async () => {
    expect(
      (await parseConfig({})).rsbuildPlugins.some(
        item => item.name === 'rsbuild:assets-retry',
      ),
    ).toBeFalsy();

    expect(
      (
        await parseConfig({
          output: {
            assetsRetry: {},
          },
        })
      ).rsbuildPlugins.some(item => item.name === 'rsbuild:assets-retry'),
    ).toBeTruthy();
  });

  test('tools.htmlPlugin should preserve async template parameters', async () => {
    const { rsbuildConfig } = await parseConfig({
      html: {
        mountId: 'app',
      },
    });
    const htmlPlugin = rsbuildConfig.tools!.htmlPlugin as (
      config: Record<string, any>,
    ) => void;
    const config = {
      title: 'Modern.js',
      templateParameters: async () => ({
        htmlPlugin: {
          tags: {
            headTags: [],
            bodyTags: [],
          },
        },
        custom: 'value',
      }),
    };

    htmlPlugin(config);

    await expect(config.templateParameters()).resolves.toEqual({
      title: 'Modern.js',
      meta: undefined,
      mountId: 'app',
      htmlPlugin: {
        tags: {
          headTags: [],
          bodyTags: [],
        },
      },
      custom: 'value',
    });
  });

  test('maps legacy dev server options in development only', async () => {
    const input = {
      dev: {
        host: 'dev.example',
        client: { path: '/hmr' },
        hmr: false,
      },
      tools: {
        devServer: { headers: { 'X-Custom-Foo': 'bar' } },
      },
    };

    rs.stubEnv('NODE_ENV', 'development');
    const dev = (await parseConfig(input)).rsbuildConfig;
    expect(dev.server).toMatchObject({
      host: 'dev.example',
      headers: { 'X-Custom-Foo': 'bar' },
    });
    expect(dev.dev).toMatchObject({ client: { path: '/hmr' }, hmr: false });

    rs.stubEnv('NODE_ENV', 'production');
    const prod = (await parseConfig(input)).rsbuildConfig;
    expect(prod.server?.host).toBeUndefined();
    expect(prod.server?.headers).toBeUndefined();
  });

  describe('CSS source map configuration', () => {
    test('should not set css source map when output.sourceMap is true', async () => {
      const config = await parseConfig({
        output: {
          sourceMap: true,
        },
      });

      expect(config.rsbuildConfig.output?.sourceMap).toBe(true);
      expect(config.rsbuildConfig.output?.sourceMap).not.toHaveProperty('css');
    });

    for (const [name, env, makeOutput, expected] of [
      [
        'should set css source map to false when output.sourceMap is false',
        undefined,
        () => ({ sourceMap: false }),
        false,
      ],
      [
        'should set css source map to true when output.sourceMap.css is explicitly true',
        undefined,
        () => ({ sourceMap: { css: true } }),
        { css: true },
      ],
      [
        'should set css source map to false when output.sourceMap.css is explicitly false',
        undefined,
        () => ({ sourceMap: { css: false } }),
        { css: false },
      ],
      [
        'should set css source map to true when output.sourceMap.css is undefined in development',
        'development',
        () => ({ sourceMap: { js: 'source-map' } }),
        { js: 'source-map', css: true },
      ],
      [
        'should set css source map to false when output.sourceMap.css is undefined in production',
        'production',
        () => ({ sourceMap: { js: 'source-map' } }),
        { js: 'source-map', css: false },
      ],
      [
        'should set css source map to true when output.sourceMap is undefined in development',
        'development',
        () => ({}),
        { css: true },
      ],
      [
        'should set css source map to false when output.sourceMap is undefined in production',
        'production',
        () => ({}),
        { css: false },
      ],
      [
        'should respect explicitly set css source map in development',
        'development',
        () => ({ sourceMap: { css: false } }),
        { css: false },
      ],
      [
        'should respect explicitly set css source map in production',
        'production',
        () => ({ sourceMap: { css: true } }),
        { css: true },
      ],
    ] as const) {
      test(name, () => {
        if (env !== undefined) {
          rs.stubEnv('NODE_ENV', env);
        }
        return parseConfig({ output: makeOutput() }).then(config => {
          expect(config.rsbuildConfig.output?.sourceMap).toEqual(expected);
        });
      });
    }
  });
});
