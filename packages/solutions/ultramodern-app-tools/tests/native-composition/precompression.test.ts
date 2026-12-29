import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync, gzipSync } from 'node:zlib';
import { applyPlugins, type ProdServerOptions } from '@modern-js/prod-server';
import { createServerBase } from '@modern-js/server-core';
import ultramodernServerPlugin from '@modern-js/server-runtime-extensions/server-plugin';
import {
  type AppUserConfig,
  presetUltramodern,
} from '@modern-js/ultramodern-app-tools';
import { createRsbuild } from '@rsbuild/core';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const ownArchive = gzipSync('a file the application ships itself');

/** Production browser build of one compressible script and one public file. */
const build = async (
  config: AppUserConfig,
  environment: { MODERNJS_DEPLOY?: string } = {},
) => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'um-precompression-')),
  );
  directories.push(root);
  fs.mkdirSync(path.join(root, 'public'));
  fs.writeFileSync(path.join(root, 'public/dataset.json.gz'), ownArchive);
  fs.writeFileSync(
    path.join(root, 'index.js'),
    `console.log(${JSON.stringify('compressible fixture text '.repeat(2000))});`,
  );
  const { builderPlugins } = presetUltramodern(config, {
    environment: {
      NODE_ENV: 'production',
      MODERN_TARGET: 'browser',
      ASSET_PREFIX: '/',
      ...environment,
    },
  });
  if (builderPlugins === undefined) throw new Error('Missing preset plugins');
  const rsbuild = await createRsbuild({
    cwd: root,
    rsbuildConfig: {
      mode: 'production',
      source: { entry: { index: './index.js' } },
      output: { filenameHash: false },
      plugins: builderPlugins,
    },
  });
  await rsbuild.build();
  const dist = path.join(root, 'dist');
  return {
    dist,
    copies: fs
      .readdirSync(dist, { recursive: true, encoding: 'utf8' })
      .filter(file => /\.(?:br|gz)$/u.test(file) && file !== 'dataset.json.gz')
      .map(file => file.split(path.sep).join('/'))
      .sort(),
    ownArchive: fs.readFileSync(path.join(dist, 'dataset.json.gz')),
  };
};

const allCopies = ['static/js/index.js.br', 'static/js/index.js.gz'];

describe('deploy-target precompression default', () => {
  it.each([
    ['deploy.target', { deploy: { target: 'cloudflare' } }, {}],
    ['MODERNJS_DEPLOY', {}, { MODERNJS_DEPLOY: 'cloudflare' }],
  ] as const)(
    'emits no copies for Cloudflare selected by %s and keeps an app-owned .gz file',
    async (_source, config, environment) => {
      const output = await build(config, environment);
      expect(output.copies).toEqual([]);
      expect(fs.existsSync(path.join(output.dist, 'static/js/index.js'))).toBe(
        true,
      );
      expect(output.ownArchive).toEqual(ownArchive);
    },
  );

  it('keeps the copies in a Node build, where the server answers with Brotli', async () => {
    const { copies, dist } = await build({ deploy: { target: 'node' } });
    expect(copies).toEqual(allCopies);

    const options = {
      pwd: dist,
      routes: [],
      serverConfigPath: path.join(dist, 'modern.server.js'),
      appContext: { apiDirectory: '', lambdaDirectory: '', appDirectory: dist },
      config: {
        html: {},
        output: {},
        source: {},
        tools: {},
        server: { logger: false },
        bff: {},
        dev: {},
        security: {},
      },
      plugins: [ultramodernServerPlugin()],
    } as unknown as ProdServerOptions;
    const server = createServerBase(options);
    await applyPlugins(server, options);
    await server.init();
    const response = await server.request('/static/js/index.js', {
      headers: { 'accept-encoding': 'gzip, br' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBe('br');
    expect(
      brotliDecompressSync(Buffer.from(await response.arrayBuffer())),
    ).toEqual(fs.readFileSync(path.join(dist, 'static/js/index.js')));
  });

  it.each([
    [true, allCopies],
    [{ gzip: false }, ['static/js/index.js.br']],
  ] as const)(
    'honours an explicit Cloudflare setting: %j',
    async (precompress, expected) => {
      const { copies } = await build({
        deploy: { target: 'cloudflare' },
        output: { precompress },
      });
      expect(copies).toEqual(expected);
    },
  );
});
