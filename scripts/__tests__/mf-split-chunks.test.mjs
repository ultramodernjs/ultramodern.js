import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(
  new URL(
    '../../packages/solutions/app-tools-extensions/package.json',
    import.meta.url,
  ),
);
const { createRsbuild } = require('@rsbuild/core');
const {
  patchBundlerConfig,
} = require('@module-federation/modern-js-v3/config-plugin');

async function splitChunks(enableSSR, isServer = false) {
  const selected = chunk => chunk.selected;
  const rsbuild = await createRsbuild({
    rsbuildConfig: {
      source: { entry: { index: './src/index.js' } },
      tools: {
        bundlerChain(chain) {
          chain.optimization.splitChunks({
            chunks: selected,
            cacheGroups: {
              vendor: { chunks: 'all', enforce: true },
              local: { chunks: selected },
              disabled: false,
            },
            fallbackCacheGroup: { chunks: selected },
          });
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

test('federated SSR keeps initial chunks out of client cache groups without widening custom filters', async () => {
  const { chunks, cacheGroups, fallbackCacheGroup } = await splitChunks(true);
  assert.equal(cacheGroups.vendor.chunks, 'async');
  assert.equal(cacheGroups.vendor.enforce, true);
  assert.equal(cacheGroups.disabled, false);
  for (const accepts of [
    chunks,
    cacheGroups.local.chunks,
    fallbackCacheGroup.chunks,
  ]) {
    assert.equal(accepts({ canBeInitial: () => true, selected: true }), false);
    assert.equal(accepts({ canBeInitial: () => false, selected: true }), true);
    assert.equal(
      accepts({ canBeInitial: () => false, selected: false }),
      false,
    );
  }
  for (const config of [
    await splitChunks(false),
    await splitChunks(true, true),
  ]) {
    assert.equal(config.cacheGroups.vendor.chunks, 'all');
  }
});
