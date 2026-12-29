import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startSmokeProcess } from '../browser-smoke/bootstrap.mjs';
import { waitForTarget } from '../browser-smoke/http-validate.mjs';
import { createProcessEnv } from '../published-create-proof/constants.mjs';
import { claimPort } from '../renderer-mf-lifecycle-proof/port-lease.mjs';
import { assertBrowser } from './browser.mjs';
import { assertStaticSite } from './oracle.mjs';

/**
 * @typedef {Parameters<typeof assertStaticSite>[0]['target']} Target
 * @typedef {import('./pages.mjs').Hydration} Hydration
 */

/** @param {string} baseURL @param {string} directory @param {Target} target */
async function assertCloudflareSurface(baseURL, directory, target) {
  const config = JSON.parse(
    fs.readFileSync(path.join(directory, 'wrangler.json'), 'utf8'),
  );
  assert.equal(config.assets.directory, './public');
  if (target === 'assets-only') {
    assert.equal(config.main, undefined);
    assert.equal(config.assets.binding, undefined);
    assert.equal(config.assets.run_worker_first, undefined);
    assert.equal(config.assets.html_handling, 'auto-trailing-slash');
    assert.equal(config.assets.not_found_handling, 'none');
    assert.equal(config.env.custom404.assets.not_found_handling, '404-page');
    for (const file of [
      'package.json',
      'server/index.mjs',
      'server/modern-worker-manifest.json',
      'worker',
      'bundles',
    ]) {
      assert(!fs.existsSync(path.join(directory, file)), `Unexpected ${file}`);
    }
    assert(fs.statSync(path.join(directory, 'public/_headers')).isFile());
    const headers = await fetch(new URL('/_headers', baseURL), {
      method: 'HEAD',
      redirect: 'manual',
    });
    assert.equal(
      headers.status,
      404,
      'Wrangler must consume, not serve, _headers',
    );
  } else {
    assert.equal(config.assets.binding, 'ASSETS');
    assert.equal(config.assets.run_worker_first, true);
    assert(fs.statSync(path.join(directory, config.main)).isFile());
  }
  const document = await fetch(baseURL, { method: 'HEAD', redirect: 'manual' });
  assert.equal(document.headers.get('x-content-type-options'), 'nosniff');
  assert.match(document.headers.get('x-robots-tag') ?? '', /noindex/u);
  assert(
    document.headers.has('content-security-policy-report-only') ||
      document.headers.has('content-security-policy'),
  );
  for (const file of ['mf-manifest.json', 'remoteEntry.js']) {
    const response = await fetch(new URL(`/${file}`, baseURL), {
      headers: { Origin: 'http://127.0.0.1' },
      redirect: 'manual',
    });
    await response.body?.cancel();
    assert.equal(response.status, 200, file);
    assert.equal(
      response.headers.get('access-control-allow-origin'),
      '*',
      file,
    );
  }
  const publicDir = path.join(directory, 'public');
  const robots = await fetch(new URL('/robots.txt', baseURL), {
    redirect: 'manual',
  });
  assert.equal(robots.status, 200);
  assert.equal(
    await robots.text(),
    fs.readFileSync(path.join(publicDir, 'robots.txt'), 'utf8'),
  );
  const files = fs.readdirSync(publicDir, {
    recursive: true,
    encoding: 'utf8',
  });
  assert.deepEqual(
    files.filter(file => /\.map(?:\.(?:gz|br))?$/iu.test(file)),
    [],
  );
}

/** @param {string} baseURL @param {string} directory @param {Target} target */
async function assertPrivateInputs(baseURL, directory, target) {
  for (const file of [
    'modern.config.json',
    'route.json',
    'server/route.json',
    'routes-manifest.json',
    'nestedRoutes.json',
    'renderer-build.json',
    'loadable-stats.json',
    'release/microvertical-release-envelope.json',
    'release/microvertical-release-identity-carriers.json',
    'mf-stats.json',
    '@mf-types.zip',
    'remoteEntry.js.map',
  ]) {
    assert(
      !fs.existsSync(path.join(directory, 'public', file)),
      `Private file published: ${file}`,
    );
    const response = await fetch(new URL(`/${file}`, baseURL), {
      redirect: 'manual',
    });
    await response.body?.cancel();
    assert.equal(response.status, 404, `${target} served /${file}`);
  }

  // The host can discover producer styles without fetching the route graph.
  // Compare to this target's private manifest, never to the last built dist.
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(
        directory,
        target === 'node' ? '' : 'server',
        'routes-manifest.json',
      ),
      'utf8',
    ),
  );
  const styles = new Set();
  for (const route of Object.values(manifest.routeAssets)) {
    for (const asset of [
      ...(route.assets ?? []),
      ...(route.referenceCssAssets ?? []),
    ]) {
      if (asset.endsWith('.css')) styles.add(asset);
    }
  }
  const projection = await fetch(new URL('/mf-route-css.json', baseURL), {
    redirect: 'manual',
    headers: { Origin: 'http://127.0.0.1' },
  });
  if (!styles.size) {
    await projection.body?.cancel();
    assert.equal(projection.status, 404);
    return;
  }
  assert.equal(projection.status, 200);
  assert.equal(projection.headers.get('access-control-allow-origin'), '*');
  const data = await projection.json();
  assert.deepEqual(Object.keys(data), ['css']);
  assert.deepEqual([...data.css].sort(), [...styles].sort());
}

/**
 * Execute the deployed entry and Wrangler's real ASSETS routing. Reading the
 * dist HTML or emulating the fetch binding misses platform redirects.
 * @param {{appDir:string, workDir:string, env:NodeJS.ProcessEnv}} context
 * @param {Target} target
 * @param {Hydration} hydration
 * @param {'custom404'} [environment]
 */
export async function serveAndVerify(
  { appDir, workDir, env },
  target,
  hydration,
  environment,
) {
  assert(!environment || target === 'assets-only');
  const node = target === 'node';
  const directory = path.join(appDir, '.output', node ? 'node' : 'cloudflare');
  const port = await claimPort();
  const baseURL = `http://localhost:${port.port}`;
  const args = node
    ? ['index.js']
    : [
        'exec',
        'wrangler',
        'dev',
        '--local',
        ...(environment ? ['--env', environment] : []),
        '--config',
        path.join(directory, 'wrangler.json'),
        '--port',
        String(port.port),
        '--ip',
        '127.0.0.1',
        '--inspector-port',
        '0',
      ];
  try {
    await port.release();
    const server = startSmokeProcess(node ? process.execPath : 'pnpm', args, {
      cwd: node ? directory : appDir,
      env: createProcessEnv({
        ...env,
        PORT: String(port.port),
        WRANGLER_SEND_METRICS: 'false',
      }),
      logPath: path.join(
        workDir,
        `${target}-${hydration}-${environment ?? 'default'}.log`,
      ),
    });
    try {
      await waitForTarget(
        {
          app: { id: 'website' },
          baseUrl: baseURL,
          routes: { ssr: '/', mfManifest: '/mf-manifest.json' },
        },
        {
          fetchImpl: fetch,
          serverExit: server.exited,
          serverLogPath: server.logPath,
        },
      );
      if (environment === 'custom404') {
        const body = fs.readFileSync(
          path.join(directory, 'public/404.html'),
          'utf8',
        );
        assert.match(body, /Page not found in the Prague notebook/u);
        for (const method of ['GET', 'HEAD']) {
          const response = await fetch(new URL('/en/blog/nope/?x=1', baseURL), {
            method,
            redirect: 'manual',
          });
          assert.equal(response.status, 404, `${method} custom 404`);
          assert.equal(await response.text(), method === 'HEAD' ? '' : body);
        }
        return;
      }
      const rows = await assertStaticSite({ baseURL, target, hydration });
      console.log({ target, hydration, requests: rows.length });
      if (!node) await assertCloudflareSurface(baseURL, directory, target);
      await assertPrivateInputs(baseURL, directory, target);
      await assertBrowser(baseURL, hydration);
    } catch (error) {
      console.error(fs.readFileSync(server.logPath, 'utf8').slice(-4000));
      throw error;
    } finally {
      await server.stop();
    }
  } finally {
    await port.free();
  }
}
