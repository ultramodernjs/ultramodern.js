import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyUltraModernDocsPreset,
  ultraModernDocsAssets,
} from '../src/index.ts';

test('normalizes the deployment base and preserves upstream builder configuration', () => {
  const retainedBuilderPlugin = { name: 'retained-builder-plugin', setup() {} };
  const upstreamOpenGraph = { name: 'rsbuild-plugin-open-graph', setup() {} };

  const config = applyUltraModernDocsPreset(
    {
      root: '/repo/packages/document/docs',
      builderConfig: {
        plugins: [retainedBuilderPlugin, upstreamOpenGraph],
      },
    },
    {
      base: 'ultramodern.js',
      origin: 'https://bleedingdev.github.io/',
    },
  );

  assert.equal(config.base, '/ultramodern.js/');
  const plugins = config.builderConfig?.plugins;
  assert.ok(plugins);
  assert.ok(plugins.includes(retainedBuilderPlugin));
  assert.ok(!plugins.includes(upstreamOpenGraph));
  const publicDir = config.builderConfig?.server?.publicDir;
  assert.ok(Array.isArray(publicDir));
  assert.ok(
    publicDir.some(dir => dir.name === '/repo/packages/document/static'),
  );
  assert.ok(
    publicDir.some(dir => dir.name === fileURLToPath(ultraModernDocsAssets)),
  );
});

test('emits coherent Open Graph and Twitter metadata without an identity claim', () => {
  const config = applyUltraModernDocsPreset(
    { root: '/repo/packages/document/docs', builderConfig: {} },
    {
      base: '/ultramodern.js/',
      origin: 'https://bleedingdev.github.io',
    },
  );
  const plugin = config.builderConfig?.plugins?.find(
    candidate =>
      candidate != null &&
      candidate !== false &&
      'name' in candidate &&
      candidate.name === 'rsbuild-plugin-open-graph',
  );
  assert.ok(plugin && 'setup' in plugin);

  let modifyConfig:
    | ((
        config: Record<string, unknown>,
        helpers: {
          mergeRsbuildConfig: (
            extra: Record<string, unknown>,
            current: Record<string, unknown>,
          ) => Record<string, unknown>;
        },
      ) => Record<string, unknown>)
    | undefined;
  plugin.setup({
    modifyRsbuildConfig(callback: NonNullable<typeof modifyConfig>) {
      modifyConfig = callback;
    },
  } as never);
  assert.ok(modifyConfig);

  const result = modifyConfig(
    {},
    {
      mergeRsbuildConfig: extra => extra,
    },
  ) as { html: { meta: Record<string, { content: string }> } };
  const meta = result.html.meta;
  const image =
    'https://bleedingdev.github.io/ultramodern.js/img/ultramodern-social-card.png';

  assert.equal(meta['og:image']?.content, image);
  assert.equal(meta['twitter:image']?.content, image);
  assert.equal(meta['twitter:card']?.content, 'summary_large_image');
  assert.equal(meta['twitter:site'], undefined);
  assert.equal(meta['twitter:creator'], undefined);
});
