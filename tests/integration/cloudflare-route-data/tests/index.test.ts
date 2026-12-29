/**
 * @jest-environment node
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import type { Miniflare } from 'miniflare';
import {
  acquireFixtureLock,
  type ReleaseFixtureLock,
} from '../../../utils/fixtureLock';
import { setSuiteTimeout } from '../../../utils/setSuiteTimeout';
import { startWorker } from './workerd';

setSuiteTimeout(1000 * 60 * 5);

const require = createRequire(import.meta.url);
const {
  modernBuild,
  runModernCommand,
} = require('../../../utils/modernTestUtils.js');
const appDir = path.resolve(__dirname, '..');
const outputDirectory = path.join(appDir, '.output', 'cloudflare');
const cloudflareEnvironment = { MODERNJS_DEPLOY: 'cloudflare' };
const requiredWorkspacePackages = [
  '@modern-js/app-tools',
  '@modern-js/app-tools-extensions',
  '@modern-js/plugin-tanstack',
  '@modern-js/runtime',
  '@modern-js/ultramodern-app-tools',
];

type CommandResult = {
  code: number | null;
  stderr?: string;
  stdout?: string;
};

const requireSuccessfulCommand = (label: string, result: CommandResult) => {
  if (result.code !== 0) {
    throw new Error(
      `${label} failed with exit code ${String(result.code)}.\n${
        result.stdout ?? ''
      }\n${result.stderr ?? ''}`,
    );
  }
};

function cleanOutputs() {
  return Promise.all(
    [path.join(appDir, 'dist'), outputDirectory].map(directory =>
      fs.remove(directory),
    ),
  );
}

describe('Cloudflare worker route data loaders', () => {
  let releaseFixtureLock: ReleaseFixtureLock | undefined;
  let worker: Miniflare | undefined;

  const request = async (pathname: string) => {
    const response = await worker!.dispatchFetch(
      `http://localhost${pathname}`,
      { signal: AbortSignal.timeout(20_000) },
    );
    return { response, body: await response.text() };
  };

  beforeAll(async () => {
    releaseFixtureLock = await acquireFixtureLock(appDir);
    await cleanOutputs();

    requireSuccessfulCommand(
      'Cloudflare build',
      (await modernBuild(appDir, [], {
        requiredWorkspacePackages,
        env: cloudflareEnvironment,
      })) as CommandResult,
    );
    requireSuccessfulCommand(
      'Cloudflare deploy verification',
      (await runModernCommand(['deploy', '--skip-build'], {
        cwd: appDir,
        requiredWorkspacePackages,
        env: { ...cloudflareEnvironment, NODE_ENV: 'production' },
        stderr: true,
        stdout: true,
      })) as CommandResult,
    );
    worker = startWorker(outputDirectory);
    await worker.ready;
  });

  afterAll(async () => {
    try {
      await worker?.dispose();
      await cleanOutputs();
    } finally {
      await releaseFixtureLock?.();
    }
  });

  test('publishes the route data worker in the manifest', () => {
    const manifest = fs.readJsonSync(
      path.join(outputDirectory, 'server/modern-worker-manifest.json'),
    ) as {
      routeSpec: { routes: Array<Record<string, unknown>> };
      resources: { routeManifest: string };
      rendererIdentities: Record<string, unknown>;
    };

    expect(manifest.routeSpec.routes).toEqual([
      expect.objectContaining({
        entryName: 'index',
        routeDataWorker: 'worker/index-server-loaders.js',
        worker: 'worker/index.js',
        workerExists: true,
      }),
    ]);
    const routeManifest = fs.readJsonSync(
      path.join(outputDirectory, 'server/routes-manifest.json'),
    );
    expect(JSON.parse(manifest.resources.routeManifest)).toEqual(routeManifest);
    const renderer = fs.readJsonSync(
      path.join(outputDirectory, 'server/renderer-build.json'),
    );
    expect(renderer.entries.index.renderer).toBe('react');
    expect(manifest.rendererIdentities).toEqual(renderer.entries);
  });

  test.each([
    '/route.json',
    '/routes-manifest.json',
    '/renderer-build.json',
    '/server/routes-manifest.json',
    '/server/renderer-build.json',
    '/server/modern-worker-manifest.json',
    '/mf-manifest.json',
    '/mf-route-css.json',
    '/remoteEntry.js',
  ])('keeps %s off the public origin', pathname =>
    request(pathname).then(({ response }) => {
      expect(response.status, pathname).toBe(404);
    }),
  );

  test('server-renders loader routes in workerd with in-process loaders', async () => {
    const index = await request('/');
    expect(index.response.status).toBe(200);
    expect(index.body).toMatch(
      /<div id="index">worker-index:(?:<!-- -->)?index</u,
    );

    const user = await request('/user/42');
    expect(user.response.status).toBe(200);
    expect(user.body).toMatch(/<div id="user">worker-user:(?:<!-- -->)?42</u);
  });

  test('answers client route data requests from the route data worker', async () => {
    const user = await request(
      `/user/42?__loader=${encodeURIComponent('user/(id)/page')}`,
    );
    expect(user.response.status).toBe(200);
    expect(user.response.headers.get('X-Modernjs-Response')).toBe('yes');
    expect(user.body).toContain('{"id":"42"}');

    const index = await request('/?__loader=page');
    expect(index.response.status).toBe(200);
    expect(index.response.headers.get('X-Modernjs-Response')).toBe('yes');
    expect(index.body).toContain('{"page":"index"}');
  });

  test('encodes loader redirects, thrown responses and errors like the Node server', async () => {
    const redirect = await request('/redirect?__loader=redirect/page');
    expect(redirect.response.status).toBe(204);
    expect(redirect.response.headers.get('X-Modernjs-Redirect')).toBe(
      '/user/7',
    );
    expect(redirect.response.headers.get('X-Modernjs-Response')).toBe('yes');
    expect(redirect.response.headers.get('Location')).toBeNull();

    const gone = await request('/gone?__loader=gone/page');
    expect(gone.response.status).toBe(410);
    expect(gone.response.headers.get('X-Modernjs-Catch')).toBe('yes');
    expect(gone.body).toBe('Gone from the worker');

    // Production builds redact loader errors.
    const error = await request('/error?__loader=error/page');
    expect(error.response.status).toBe(500);
    expect(error.response.headers.get('X-Modernjs-Error')).toBe('yes');
    expect(JSON.parse(error.body)).toEqual({
      message: 'Unexpected Server Error',
    });

    // A loader ID outside the matched route branch.
    const forbidden = await request('/user/42?__loader=page');
    expect(forbidden.response.status).toBe(403);
    expect(forbidden.response.headers.get('X-Modernjs-Error')).toBe('yes');
  });
});
