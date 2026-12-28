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
/** @typedef {NonNullable<import('@rsbuild/core').Rspack.Configuration['optimization']>['splitChunks']} SplitChunks */

/** @param {import('@rsbuild/core').Rspack.Chunk} chunk */
const selected = chunk => 'selected' in chunk && chunk.selected === true;

/** @param {unknown} accepts */
function checkFilter(accepts) {
  assert.ok(typeof accepts === 'function');
  assert.equal(accepts({ canBeInitial: () => true, selected: true }), false);
  assert.equal(accepts({ canBeInitial: () => false, selected: true }), true);
  assert.equal(accepts({ canBeInitial: () => false, selected: false }), false);
}

for (const format of ['cjs', 'esm', 'esm-node']) {
  test(`${format}: federated SSR restricts client split chunks without widening custom filters`, async () => {
    const url =
      format === 'cjs'
        ? cjs
        : new URL(`../../${format}/cli/configPlugin.mjs`, cjs);
    /** @type {typeof import('@module-federation/modern-js-v3/config-plugin')} */
    const { patchBundlerConfig } = await import(url.href);
    /** @param {NonNullable<SplitChunks>} splitChunks */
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
      return config?.optimization?.splitChunks;
    }

    const result = await configure({
      chunks: selected,
      cacheGroups: {
        vendor: { chunks: 'all', enforce: true },
        initial: { chunks: 'initial' },
        local: { chunks: selected },
        disabled: false,
      },
      fallbackCacheGroup: { chunks: selected },
    });
    assert.ok(result !== undefined && result !== false);
    const { chunks, cacheGroups, fallbackCacheGroup } = result;
    assert.ok(cacheGroups !== undefined);
    const { vendor, initial, local, disabled } = cacheGroups;
    assert.ok(typeof vendor === 'object');
    assert.ok(typeof initial === 'object');
    assert.ok(typeof local === 'object');
    assert.equal(vendor.chunks, 'async');
    assert.equal(vendor.enforce, true);
    assert.equal(initial.chunks, 'async');
    assert.equal(disabled, false);
    checkFilter(chunks);
    checkFilter(local.chunks);
    checkFilter(fallbackCacheGroup?.chunks);
    assert.equal(await configure(false), false);
    for (const options of [{ enableSSR: false }, { isServer: true }]) {
      const config = await configure(
        { cacheGroups: { vendor: { chunks: 'all' } } },
        options,
      );
      assert.ok(config !== undefined && config !== false);
      const { vendor: group } = config.cacheGroups ?? {};
      assert.ok(typeof group === 'object');
      assert.equal(group.chunks, 'all');
    }
  });
}
