import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from '@rstest/core';
import postcss, { type AcceptedPlugin } from 'postcss';
import { createBuilder } from '../../../../../cli/builder/src';
import { loadPostcssPlugin } from '../../../../../cli/builder/src/plugins/postcss';
import {
  findLoaderUses,
  unwrapConfig,
} from '../../../../../cli/builder/tests/helper';

const getPluginName = (plugin: AcceptedPlugin) =>
  typeof plugin === 'object' && 'postcssPlugin' in plugin
    ? plugin.postcssPlugin
    : undefined;

describe('plugin-postcss', () => {
  it('should configure user postcss.config plugins exactly once in each matching loader', async () => {
    const appRoot = mkdtempSync(path.join(tmpdir(), 'builder-postcss-run-'));

    try {
      writeFileSync(
        path.join(appRoot, 'package.json'),
        JSON.stringify({ name: 'postcss-run-root', version: '1.0.0' }),
      );
      writeFileSync(
        path.join(appRoot, 'postcss.config.cjs'),
        `const markerPlugin = () => ({
  postcssPlugin: 'test-marker-user-plugin',
  Once(root) {
    root.append({ prop: '--test-marker-user-runs', value: '1' });
  },
});
markerPlugin.postcss = true;
module.exports = { plugins: [markerPlugin] };
`,
      );

      const rsbuild = await createBuilder({
        bundlerType: 'rspack',
        config: {
          output: {
            overrideBrowserslist: ['chrome >= 87'],
          },
        },
        cwd: appRoot,
      });
      const config = await unwrapConfig(rsbuild);
      if (config === undefined) {
        throw new Error('Expected a builder config');
      }
      const pluginsArrays = findLoaderUses(
        config.module?.rules,
        /postcss-loader/,
      )
        .map(
          (use): AcceptedPlugin[] | undefined =>
            use.options?.postcssOptions?.plugins,
        )
        .filter((plugins): plugins is AcceptedPlugin[] =>
          Array.isArray(plugins),
        );

      expect(pluginsArrays.length).toBeGreaterThan(0);

      for (const plugins of pluginsArrays) {
        const names = plugins.map(getPluginName);
        expect(
          names.filter(name => name === 'test-marker-user-plugin'),
        ).toEqual(['test-marker-user-plugin']);
        expect(names.filter(name => name === 'autoprefixer')).toEqual([
          'autoprefixer',
        ]);
        expect(names.indexOf('test-marker-user-plugin')).toBeLessThan(
          names.indexOf('autoprefixer'),
        );

        const result = await postcss(plugins).process(
          '.marker { color: red; }',
          { from: undefined },
        );
        expect(
          result.css.match(/--test-marker-user-runs/gu) ?? [],
        ).toHaveLength(1);
      }
    } finally {
      rmSync(appRoot, { recursive: true, force: true });
    }
  });

  it('should resolve postcss plugins from the app root when the builder cannot resolve them', () => {
    const appRoot = mkdtempSync(path.join(tmpdir(), 'builder-postcss-root-'));

    try {
      const pluginName = 'test-postcss-plugin-from-app-root';
      const pluginDir = path.join(appRoot, 'node_modules', pluginName);
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        path.join(appRoot, 'package.json'),
        JSON.stringify({ name: 'app-root', version: '1.0.0', private: true }),
      );
      writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: pluginName,
          version: '1.0.0',
          main: 'index.js',
        }),
      );
      writeFileSync(
        path.join(pluginDir, 'index.js'),
        `module.exports = { postcssPlugin: '${pluginName}' };\n`,
      );

      expect(loadPostcssPlugin(pluginName, appRoot)).toEqual({
        postcssPlugin: pluginName,
      });
    } finally {
      rmSync(appRoot, { recursive: true, force: true });
    }
  });

  it('should throw when a postcss plugin cannot be resolved anywhere', () => {
    const appRoot = mkdtempSync(path.join(tmpdir(), 'builder-postcss-empty-'));

    try {
      expect(() =>
        loadPostcssPlugin('test-postcss-plugin-that-does-not-exist', appRoot),
      ).toThrow(/test-postcss-plugin-that-does-not-exist/);
    } finally {
      rmSync(appRoot, { recursive: true, force: true });
    }
  });
});
