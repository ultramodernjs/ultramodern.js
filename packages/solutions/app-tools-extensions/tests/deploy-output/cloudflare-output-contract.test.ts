import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import { verifyCloudflareOutput } from '@modern-js/app-tools-extensions/cloudflare-output-verifier';
import { temporaryDirectory } from '../temporary-directory';

const writeFile = async (root: string, filename: string, content: string) => {
  const filePath = path.join(root, filename);
  await fs.mkdir(path.dirname(filePath), {
    recursive: true,
  });
  await fs.writeFile(filePath, content);
};

const writeJson = (root: string, filename: string, value: unknown) =>
  writeFile(root, filename, JSON.stringify(value));

const createCloudflareDeployOutput = async () => {
  const appDirectory = await temporaryDirectory(
    'modern-cloudflare-output-contract-',
  );
  const distDirectory = path.join(appDirectory, 'dist');

  await writeFile(
    distDirectory,
    'html/main/index.html',
    '<!doctype html><html><head></head><body>main</body></html>',
  );
  await writeFile(
    distDirectory,
    'html/plain/index.html',
    '<!doctype html><html><head></head><body>plain</body></html>',
  );
  await writeFile(
    distDirectory,
    'static/app.js',
    'globalThis.appLoaded = true;\n',
  );
  await writeFile(
    distDirectory,
    'static/app.css',
    'body { color: #123456; }\n',
  );
  await writeFile(
    distDirectory,
    'worker/main.js',
    `exports.requestHandler = function requestHandler() { return new Response('fixture worker'); };\n`,
  );
  await writeJson(distDirectory, 'routes-manifest.json', {
    routeAssets: {
      main: {
        assets: ['static/app.js', 'static/app.css'],
        referenceCssAssets: ['static/app.css'],
      },
    },
  });
  await writeJson(distDirectory, 'loadable-stats.json', {
    name: 'cloudflare-output-contract',
  });
  await writeJson(distDirectory, 'route.json', {
    routes: [
      {
        urlPath: '/',
        entryName: 'main',
        entryPath: 'html/main/index.html',
        isSSR: true,
        worker: 'worker/main.js',
        bundle: 'bundles/main.js',
      },
      {
        urlPath: '/plain',
        entryName: 'plain',
        entryPath: 'html/plain/index.html',
        isSSR: false,
      },
    ],
  });
  await writeFile(
    distDirectory,
    '_headers',
    `/*\n  X-Frame-Options: DENY\n\n/static/*\n  Cache-Control: public, max-age=31536000, immutable\n`,
  );
  await writeJson(distDirectory, '_routes.json', {
    version: 1,
    include: ['/*'],
    exclude: ['/static/*'],
  });

  const outputDirectory = path.join(
    appDirectory,
    '.output',
    '.cloudflare-test',
  );
  const preset = createCloudflarePreset({
    appContext: {
      deployOutput: {
        target: 'cloudflare',
        stagingDirectory: outputDirectory,
      },
      appDirectory,
      distDirectory,
      serverPlugins: [],
    } as any,
    modernConfig: {
      deploy: {
        worker: {
          compatibilityDate: '2026-06-02',
          name: 'modern-cloudflare-output-contract',
          wrangler: {
            observability: { enabled: true },
            vars: { FEATURE_FLAG: 'contract' },
          },
        },
      },
    } as any,
    api: { isPluginExists: () => false } as any,
  });

  for (const step of [preset.prepare, preset.writeOutput, preset.genEntry]) {
    if (step !== undefined) await step();
  }
  return outputDirectory;
};

describe('cloudflare deploy output contract', () => {
  it('emits a verifiable package whose worker and assets execute', async () => {
    const outputDirectory = await createCloudflareDeployOutput();
    await expect(verifyCloudflareOutput({ outputDirectory })).resolves.toEqual({
      ok: true,
      issues: [],
    });

    const worker = (
      await import(
        `${pathToFileURL(path.join(outputDirectory, 'server/index.mjs')).href}?t=${Date.now()}`
      )
    ).default;
    const assets = {
      fetch: async (request: Request) => {
        const file = path.join(
          outputDirectory,
          'public',
          new URL(request.url).pathname,
        );
        return existsSync(file)
          ? new Response(await fs.readFile(file))
          : new Response('missing', { status: 404 });
      },
    };

    const ssrResponse = await worker.fetch(
      new Request('https://example.com/'),
      { ASSETS: assets },
    );
    if (!(ssrResponse instanceof Response))
      throw new Error('Expected a Worker response');
    expect(ssrResponse.status).toBe(200);
    await expect(ssrResponse.text()).resolves.toBe('fixture worker');

    const staticResponse = await worker.fetch(
      new Request('https://example.com/static/app.js'),
      {
        ASSETS: assets,
      },
    );
    if (!(staticResponse instanceof Response))
      throw new Error('Expected a Worker response');
    expect(staticResponse.status).toBe(200);
    expect(await staticResponse.text()).toBe('globalThis.appLoaded = true;\n');

    const wrangler = JSON.parse(
      await fs.readFile(path.join(outputDirectory, 'wrangler.json'), 'utf8'),
    );
    expect(wrangler).toMatchObject({
      main: 'server/index.mjs',
      observability: { enabled: true },
      vars: { FEATURE_FLAG: 'contract' },
    });
  });
});
