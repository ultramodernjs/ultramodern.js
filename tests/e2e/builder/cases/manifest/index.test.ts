import assert from 'node:assert/strict';
import { expect, test } from '@playwright/test';
import { join } from 'path';
import { build } from '../../scripts/shared';

const fixtures = __dirname;

test('enableAssetManifest', async () => {
  const builder = await build({
    cwd: fixtures,
    entry: {
      main: join(fixtures, 'src/index.jsx'),
    },
    builderConfig: {
      output: {
        enableAssetManifest: true,
        legalComments: 'none',
      },
      splitChunks: false,
    },
  });

  const files = await builder.unwrapOutputJSON();

  const manifestContent = Object.entries(files).find(([file]) =>
    file.endsWith('asset-manifest.json'),
  )?.[1];
  assert(manifestContent !== undefined, 'Missing asset-manifest.json output');

  const manifest = JSON.parse(manifestContent);

  // main.js、index.html、main.js.map
  expect(Object.keys(manifest.files).length).toBe(3);
  expect(manifest.entrypoints.length).toBe(1);

  builder.close();
});
