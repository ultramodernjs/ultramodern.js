import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const require = createRequire(
  new URL(
    '../../packages/solutions/app-tools-extensions/package.json',
    import.meta.url,
  ),
);
const { createRsbuild } = require('@rsbuild/core');
const cjs = pathToFileURL(
  require.resolve('@module-federation/modern-js-v3/config-plugin'),
);
const selected = chunk => chunk.selected;

for (const format of ['cjs', 'esm', 'esm-node']) {
  test(`${format}: federated SSR restricts client split chunks without widening custom filters`, async () => {
    const { patchBundlerConfig } = await import(
      format === 'cjs'
        ? cjs
        : new URL(`../../${format}/cli/configPlugin.mjs`, cjs)
    );
    async function configure(
      splitChunks,
      { enableSSR = true, isServer = false } = {},
    ) {
      const rsbuild = await createRsbuild({
        rsbuildConfig: {
          source: { entry: { index: './src/index.js' } },
          tools: {
            bundlerChain(chain) {
              chain.optimization.splitChunks(splitChunks);
              patchBundlerConfig({
                chain,
                enableSSR,
                isServer,
                modernjsConfig: {},
                mfConfig: { name: 'host' },
              });
            },
          },
        },
      });
      const [config] = await rsbuild.initConfigs();
      return config.optimization.splitChunks;
    }

    const { chunks, cacheGroups, fallbackCacheGroup } = await configure({
      chunks: selected,
      cacheGroups: {
        vendor: { chunks: 'all', enforce: true },
        initial: { chunks: 'initial' },
        local: { chunks: selected },
        disabled: false,
      },
      fallbackCacheGroup: { chunks: selected },
    });
    assert.equal(cacheGroups.vendor.chunks, 'async');
    assert.equal(cacheGroups.vendor.enforce, true);
    assert.equal(cacheGroups.initial.chunks, 'async');
    assert.equal(cacheGroups.disabled, false);
    for (const accepts of [
      chunks,
      cacheGroups.local.chunks,
      fallbackCacheGroup.chunks,
    ]) {
      assert.equal(
        accepts({ canBeInitial: () => true, selected: true }),
        false,
      );
      assert.equal(
        accepts({ canBeInitial: () => false, selected: true }),
        true,
      );
      assert.equal(
        accepts({ canBeInitial: () => false, selected: false }),
        false,
      );
    }
    assert.equal(await configure(false), false);
    for (const options of [{ enableSSR: false }, { isServer: true }]) {
      const config = await configure(
        { cacheGroups: { vendor: { chunks: 'all' } } },
        options,
      );
      assert.equal(config.cacheGroups.vendor.chunks, 'all');
    }
  });
}
