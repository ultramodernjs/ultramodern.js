import { afterEach, describe, expect, it, rs } from '@rstest/core';
import postcss from 'postcss';
import { createBuilder } from '../src';
import { matchRules, unwrapConfig } from './helper';

describe('plugin-postcssLegacy', () => {
  afterEach(() => {
    rs.unstubAllEnvs();
  });

  it('should register postcss plugin by browserslist', async () => {
    const rsbuild = await createBuilder({
      bundlerType: 'rspack',
      config: {
        output: {
          overrideBrowserslist: ['chrome >= 87'],
        },
      },
      cwd: '',
    });

    const config = await unwrapConfig(rsbuild);

    expect(matchRules({ config, testFile: 'a.css' })).toMatchSnapshot();
    expect(matchRules({ config, testFile: 'a.sass' })).toMatchSnapshot();
    expect(matchRules({ config, testFile: 'a.less' })).toMatchSnapshot();
  });

  it('should allow tools.postcss to override the plugins', async () => {
    const rsbuild = await createBuilder({
      bundlerType: 'rspack',
      config: {
        tools: {
          postcss: {
            postcssOptions: {
              plugins: [
                {
                  postcssPlugin: 'postcss-plugin-test-override',
                  AtRule: {},
                },
              ],
            },
          },
        },
      },
      cwd: '',
    });

    const config = await unwrapConfig(rsbuild);

    expect(matchRules({ config, testFile: 'a.css' })).toMatchSnapshot();
    expect(matchRules({ config, testFile: 'a.sass' })).toMatchSnapshot();
    expect(matchRules({ config, testFile: 'a.less' })).toMatchSnapshot();
  });

  it('should register postcss plugin correctly when injectStyles is enabled in dev environment', async () => {
    rs.stubEnv('NODE_ENV', 'development');
    const rsbuild = await createBuilder({
      bundlerType: 'rspack',
      config: {
        output: {
          injectStyles: true,
        },
      },
      cwd: '',
    });

    const config = await unwrapConfig(rsbuild);

    expect(matchRules({ config, testFile: 'a.css' })).toMatchSnapshot();
  });

  it.each([
    [undefined, '#00000080'],
    [['chrome 57'], 'rgba(0,0,0,.5)'],
  ] as const)(
    'minifies injected production CSS for %j',
    async (targets, color) => {
      rs.stubEnv('NODE_ENV', 'production');

      const rsbuild = await createBuilder({
        bundlerType: 'rspack',
        config: {
          output: {
            injectStyles: true,
            ...(targets && { overrideBrowserslist: [...targets] }),
          },
        },
        cwd: '',
      });

      const config = await unwrapConfig(rsbuild);
      const rules = matchRules({ config, testFile: 'a.css' });
      const loader = rules
        .flatMap(rule => rule.oneOf ?? [])
        .flatMap(rule => (Array.isArray(rule.use) ? rule.use : []))
        .find(
          entry =>
            typeof entry === 'object' &&
            entry?.loader?.includes('postcss-loader'),
        );
      if (!loader || typeof loader !== 'object') {
        throw new Error('Expected a PostCSS loader for injected CSS');
      }
      const options: unknown = loader.options;
      const postcssOptions =
        options && typeof options === 'object' && 'postcssOptions' in options
          ? options.postcssOptions
          : undefined;
      const plugins =
        postcssOptions &&
        typeof postcssOptions === 'object' &&
        'plugins' in postcssOptions
          ? postcssOptions.plugins
          : undefined;
      if (!Array.isArray(plugins)) {
        throw new Error('Expected configured PostCSS plugins');
      }

      const result = await postcss(plugins).process(
        `.fixture {
        color: rgba(0, 0, 0, 0.5);
        background-image: url("./assets/img.svg");
        padding-top: env(safe-area-inset-top);
        padding-right: 0;
        padding-bottom: 0;
        padding-left: 0;
      }`,
        { from: undefined },
      );
      expect(result.warnings()).toEqual([]);
      expect(result.css).toBe(
        `.fixture{color:${color};background-image:url("./assets/img.svg");padding-top:env(safe-area-inset-top);padding-right:0;padding-bottom:0;padding-left:0}`,
      );
    },
  );
});

describe('lightningcss-loader', () => {
  it('should register lightningcss-loader and disable postcss-loader when lightningcssLoader enabled', async () => {
    const rsbuild = await createBuilder({
      bundlerType: 'rspack',
      config: {
        tools: {
          lightningcssLoader: true,
        },
      },
      cwd: '',
    });

    const config = await unwrapConfig(rsbuild);

    expect(matchRules({ config, testFile: 'a.css' })).toMatchSnapshot();
  });

  it('should register lightningcss-loader and postcss-loader both', async () => {
    const rsbuild = await createBuilder({
      bundlerType: 'rspack',
      config: {
        tools: {
          lightningcssLoader: true,
          postcss: {
            postcssOptions: {
              plugins: [
                {
                  postcssPlugin: 'postcss-plugin-test',
                  AtRule: {},
                },
              ],
            },
          },
        },
      },
      cwd: '',
    });

    const config = await unwrapConfig(rsbuild);

    expect(matchRules({ config, testFile: 'a.css' })).toMatchSnapshot();
  });
});
