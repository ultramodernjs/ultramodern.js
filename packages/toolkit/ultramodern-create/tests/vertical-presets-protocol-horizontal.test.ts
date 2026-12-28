import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import type { TestContext } from '@rstest/core';
import type {
  AddUltramodernVerticalOptions,
  UltramodernGenerationResult,
} from '../src/ultramodern-workspace';
import { addUltramodernVertical } from '../src/ultramodern-workspace';
import {
  createWorkspace,
  linkInstalledEffectCompiler,
  linkWorkspaceFormatterDependencies,
  runValidation,
} from './helpers/workspace-kit';

const MODERN_VERSION = '3.2.1';
const require = createRequire(import.meta.url);
const oxlintEntry = require.resolve('oxlint', {
  paths: [path.dirname(require.resolve('ultracite/oxlint/core'))],
});
const oxlintBin = path.resolve(path.dirname(oxlintEntry), '../bin/oxlint');

function trackPhases(onTestFailed: TestContext['onTestFailed']) {
  const startedAt = performance.now();
  let phase = 'workspace generation';
  let phaseStartedAt = startedAt;
  const completedPhases: Record<string, number> = {};
  onTestFailed(() => {
    const failedAt = performance.now();
    console.error(
      `[vertical-presets] phase=${phase}; phase elapsed=${Math.round(failedAt - phaseStartedAt)}ms; total elapsed=${Math.round(failedAt - startedAt)}ms; completed phases=${JSON.stringify(completedPhases)}`,
    );
  });
  return (nextPhase: string) => {
    const now = performance.now();
    completedPhases[phase] = Math.round(now - phaseStartedAt);
    phase = nextPhase;
    phaseStartedAt = now;
  };
}

async function withWorkspace(
  fn: (workspaceDir: string) => Promise<void>,
  prefix = 'um-preset-',
) {
  const { tempRoot, workspaceDir } = await createWorkspace('preset-workspace', {
    tempPrefix: prefix,
  });
  try {
    await fn(workspaceDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function add(
  workspaceDir: string,
  name: string,
  extra: Partial<AddUltramodernVerticalOptions> = {},
): Promise<UltramodernGenerationResult> {
  return await addUltramodernVertical({
    workspaceRoot: workspaceDir,
    name,
    modernVersion: MODERN_VERSION,
    ...extra,
  });
}

function verticalPaths(result: UltramodernGenerationResult, name: string) {
  const prefix = `verticals/${name}/`;
  return new Set(
    result.createdPaths
      .filter(relativePath => relativePath.startsWith(prefix))
      .map(relativePath => relativePath.slice(prefix.length)),
  );
}

function assertWorkspaceValid(workspaceDir: string) {
  const result = runValidation(workspaceDir);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('api-only and ui-only presets keep their distinct generated surfaces', async () => {
  await withWorkspace(async dir => {
    const apiResult = await add(dir, 'headless', { preset: 'api-only' });
    const apiFiles = verticalPaths(apiResult, 'headless');
    assert.ok(apiFiles.has('api/index.ts'));
    assert.ok(apiFiles.has('shared/api.ts'));
    assert.ok(!apiFiles.has('src/routes/layout.tsx'));
    assert.ok(!apiFiles.has('module-federation.config.ts'));
    assert.ok(apiFiles.has('shared/headless-client.ts'));
    assert.ok(!apiFiles.has('src/modern.runtime.ts'));
    assert.ok(!apiFiles.has('src/modern-app-env.d.ts'));
    assert.ok(!fs.existsSync(path.join(dir, 'verticals/headless/src')));
    const apiConfig = fs.readFileSync(
      path.join(dir, 'verticals/headless/modern.config.ts'),
      'utf-8',
    );
    assert.doesNotMatch(apiConfig, /withBuildConfigEnvironment/u);
    assert.deepEqual(
      apiResult.deliveryUnits
        ?.find(unit => unit.unitId.endsWith('/headless'))
        ?.surfaces.map(surface => surface.kind),
      ['api'],
    );

    const uiResult = await add(dir, 'presentational', { preset: 'ui-only' });
    const uiFiles = verticalPaths(uiResult, 'presentational');
    assert.ok(uiFiles.has('src/routes/layout.tsx'));
    assert.ok(uiFiles.has('src/federation-entry.tsx'));
    assert.ok(!uiFiles.has('shared/api.ts'));
    assert.ok(!uiFiles.has('api/index.ts'));
    assert.ok(
      uiResult.deliveryUnits
        ?.find(unit => unit.unitId.endsWith('/presentational'))
        ?.surfaces.every(surface => surface.kind !== 'api'),
    );
  });
});

test('topology rehydration preserves protocol, profile and delivery-unit identity', async ({
  onTestFailed,
}) => {
  const setPhase = trackPhases(onTestFailed);
  await withWorkspace(async dir => {
    setPhase('compiler fixture setup');
    linkInstalledEffectCompiler(dir);
    setPhase('add catalog');
    await add(dir, 'catalog', { apiProtocol: 'rpc' });
    setPhase('add design-system');
    await add(dir, 'design-system', { horizontalRemote: true });

    setPhase('initial topology assertions');
    const topologyPath = path.join(dir, 'topology/reference-topology.json');
    const topology = JSON.parse(fs.readFileSync(topologyPath, 'utf-8'));
    const topologyEntry = (id: string) =>
      topology.verticals.find((entry: any) => entry.id === id);

    assert.equal(topologyEntry('catalog').api.protocol, 'rpc');
    assert.equal(
      topologyEntry('design-system').deliveryUnitKind,
      'horizontal-remote',
    );
    assert.ok(topologyEntry('catalog').deliveryUnit);

    const catalogIdentity = structuredClone(
      topologyEntry('catalog').deliveryUnit,
    );
    const catalogProfile = structuredClone(
      topologyEntry('catalog').rendererProfile,
    );
    setPhase('add identity-preserved');
    await add(dir, 'identity-preserved');

    setPhase('rehydrated topology assertions');
    const rehydratedTopology = JSON.parse(
      fs.readFileSync(topologyPath, 'utf-8'),
    );
    assert.equal(
      rehydratedTopology.verticals.find((entry: any) => entry.id === 'catalog')
        .api.protocol,
      'rpc',
    );
    const rehydratedCatalog = rehydratedTopology.verticals.find(
      (entry: any) => entry.id === 'catalog',
    );
    assert.deepEqual(rehydratedCatalog.deliveryUnit, catalogIdentity);
    assert.deepEqual(rehydratedCatalog.rendererProfile, catalogProfile);
    assert.equal(
      rehydratedTopology.verticals.find(
        (entry: any) => entry.id === 'design-system',
      ).deliveryUnitKind,
      'horizontal-remote',
    );
    setPhase('fixture cleanup');
  });
});

test('rpc protocol emits its contract and routes metadata without a REST surface', async ({
  onTestFailed,
}) => {
  const setPhase = trackPhases(onTestFailed);
  await withWorkspace(async dir => {
    setPhase('compiler fixture setup');
    linkInstalledEffectCompiler(dir);
    setPhase('add catalog');
    const result = await add(dir, 'catalog', { apiProtocol: 'rpc' });
    setPhase('catalog surface assertions');
    const files = verticalPaths(result, 'catalog');
    assert.ok(files.has('shared/rpc.ts'));
    assert.ok(files.has('src/api/catalog-rpc-client.ts'));
    assert.ok(!files.has('shared/api.ts'));
    assert.ok(!files.has('src/api/catalog-client.ts'));
    setPhase('add headless-rpc');
    const headless = await add(dir, 'headless-rpc', {
      preset: 'api-only',
      apiProtocol: 'rpc',
    });
    setPhase('RPC topology assertions');
    const headlessFiles = verticalPaths(headless, 'headless-rpc');
    assert.ok(headlessFiles.has('shared/headless-rpc-rpc-client.ts'));
    assert.ok(!fs.existsSync(path.join(dir, 'verticals/headless-rpc/src')));

    const overlay = JSON.parse(
      fs.readFileSync(
        path.join(dir, 'topology/local-overlays/development.json'),
        'utf-8',
      ),
    );
    const rpcUrl = `http://localhost:${result.assignedPorts['catalog']}/catalog-api/rpc`;
    assert.equal(overlay.apis.catalog, rpcUrl);
    const topology = JSON.parse(
      fs.readFileSync(
        path.join(dir, 'topology/reference-topology.json'),
        'utf-8',
      ),
    );
    assert.equal(
      topology.verticals.find((entry: any) => entry.id === 'catalog').api
        .protocol,
      'rpc',
    );
    setPhase('formatter fixture setup');
    linkWorkspaceFormatterDependencies(dir);
    fs.symlinkSync(
      path.resolve(path.dirname(oxlintEntry), '..'),
      path.join(dir, 'node_modules/oxlint'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    setPhase('lint RPC surfaces');
    const lint = spawnSync(
      process.execPath,
      [
        oxlintBin,
        'verticals/catalog/api',
        'verticals/catalog/shared',
        'verticals/catalog/src/api/catalog-rpc-client.ts',
        'verticals/headless-rpc/api',
        'verticals/headless-rpc/shared',
      ],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(
      lint.status,
      0,
      `${lint.error ?? ''}\n${lint.stdout}\n${lint.stderr}`,
    );
    setPhase('workspace validation');
    assertWorkspaceValid(dir);
    setPhase('fixture cleanup');
  });
});

test('public Cloudflare proof sends the declared RPC request and reports evidence', async () => {
  const proofModule = await import(
    pathToFileURL(
      path.resolve(
        __dirname,
        '../templates/workspace-scripts/ultramodern-cloudflare-proof.mjs',
      ),
    ).href
  );
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'catalog-cloudflare-proof',
        result: { items: [{ id: 'starter-catalog' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  try {
    const evidence = await proofModule.validateApp(
      {
        id: 'catalog',
        deploy: {
          cloudflare: {
            routes: { rpc: '/catalog-api/rpc' },
            jsonSmokeChecks: [
              {
                id: 'catalog-rpc-smoke',
                method: 'POST',
                route: '/catalog-api/rpc',
                body: {
                  jsonrpc: '2.0',
                  id: 'catalog-cloudflare-proof',
                  method: 'list',
                  params: { limit: 1 },
                },
                expect: {
                  id: 'catalog-cloudflare-proof',
                  'result.items.0.id': 'starter-catalog',
                },
              },
            ],
          },
        },
      },
      'https://catalog.example',
    );
    assert.equal(requests.length, 1);
    assert(requests[0]);
    assert.equal(requests[0].url, 'https://catalog.example/catalog-api/rpc');
    assert.equal(requests[0].init?.method, 'POST');
    assert.match(String(requests[0].init?.body), /catalog-cloudflare-proof/u);
    assert.ok(evidence.assertions.length > 0);
    assert.ok(
      evidence.assertions.every(({ status }: any) => status === 'pass'),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('generated api-only RPC entry serves the JSON-RPC probe', async () => {
  await withWorkspace(async dir => {
    await add(dir, 'catalog', { preset: 'api-only', apiProtocol: 'rpc' });
    fs.symlinkSync(
      path.resolve(__dirname, '../../../../node_modules/.pnpm/node_modules'),
      path.join(dir, 'node_modules'),
      'dir',
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(
          path.resolve(__dirname, '../node_modules/tsx/dist/loader.mjs'),
        ).href,
        '--input-type=module',
        '--eval',
        `const loaded = await import('./api/index.ts');
const runtime = loaded.default?.default ?? loaded.default;
const webHandler = runtime.createHandler();
try {
  const response = await webHandler.handler(new Request('https://catalog.example/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'catalog-cloudflare-proof', method: 'list', params: { limit: 1 } }),
  }));
  process.stdout.write('\\n__RESULT__' + JSON.stringify({ status: response.status, body: await response.json() }));
} finally {
  await webHandler.dispose();
}`,
      ],
      { cwd: path.join(dir, 'verticals/catalog'), encoding: 'utf-8' },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.deepEqual(
      JSON.parse(result.stdout.split('__RESULT__').at(-1) ?? ''),
      {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: 'catalog-cloudflare-proof',
          result: {
            items: [
              {
                id: 'starter-catalog',
                title: 'Wire a real catalog source here',
              },
            ],
          },
        },
      },
    );
  });
});

test('horizontal remote is components-only and retains delivery-unit identity', async () => {
  await withWorkspace(async dir => {
    const result = await add(dir, 'design-system', { horizontalRemote: true });
    const files = verticalPaths(result, 'design-system');
    assert.ok(files.has('src/federation-entry.tsx'));
    assert.ok(files.has('module-federation.config.ts'));
    assert.ok(!files.has('shared/api.ts'));
    assert.ok(!files.has('api/index.ts'));

    const topology = JSON.parse(
      fs.readFileSync(
        path.join(dir, 'topology/reference-topology.json'),
        'utf-8',
      ),
    );
    const entry = topology.verticals.find(
      (item: any) => item.id === 'design-system',
    );
    assert.equal(entry.kind, 'vertical');
    assert.equal(entry.deliveryUnitKind, 'horizontal-remote');
    const unit = result.deliveryUnits?.find(item =>
      item.unitId.endsWith('/design-system'),
    );
    assert.equal(unit?.kind, 'horizontal-remote');
    assert.ok(unit && unit.surfaces.every(surface => surface.kind !== 'api'));
  });
});

test('generated delivery-unit surfaces are grammar-valid and classified by kind', async () => {
  await withWorkspace(async dir => {
    const unit = (await add(dir, 'checkout')).deliveryUnits?.find(item =>
      item.unitId.endsWith('/checkout'),
    );
    assert.ok(unit, 'expected a delivery unit for the generated vertical');
    for (const surface of unit.surfaces) {
      // SurfaceRef grammar: MF expose keys such as `./Route` must be
      // sanitized before they reach a consumer of the generation result.
      assert.match(surface.surfaceId, /^[A-Za-z0-9._-]+$/u, surface.surfaceId);
    }
    assert.ok(
      unit.surfaces.some(surface => surface.kind === 'route'),
      'expected a route surface',
    );
    assert.ok(
      unit.surfaces.some(surface => surface.kind === 'component'),
      'expected a component surface',
    );
    const api = unit.surfaces.find(surface => surface.kind === 'api');
    assert.equal(api?.kind === 'api' && api.protocol, 'rest');
    assert.deepEqual(api?.locations, [
      { platform: 'http', address: '/checkout-api' },
    ]);
  });
});

// Restored: the RPC probe above proves the RPC protocol boots, but the DEFAULT
// (REST) MicroVertical API had no surviving proof that it actually serves a
// request through its generated shared contract.
test('generated REST vertical serves a request through its shared contract', async () => {
  await withWorkspace(async dir => {
    await add(dir, 'catalog');
    const installed = path.resolve(
      __dirname,
      '../../../../node_modules/.pnpm/node_modules',
    );
    const modules = path.join(dir, 'node_modules');
    fs.mkdirSync(path.join(modules, '@preset-workspace'), { recursive: true });
    for (const entry of fs.readdirSync(installed)) {
      fs.symlinkSync(
        path.join(installed, entry),
        path.join(modules, entry),
        'junction',
      );
    }
    fs.symlinkSync(
      path.join(dir, 'packages/shared-contracts'),
      path.join(modules, '@preset-workspace/shared-contracts'),
      'junction',
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(
          path.resolve(__dirname, '../node_modules/tsx/dist/loader.mjs'),
        ).href,
        '--input-type=module',
        '--eval',
        `const loaded = await import('./api/index.ts');
const runtime = loaded.default?.default ?? loaded.default;
const webHandler = runtime.createHandler();
try {
  const response = await webHandler.handler(new Request('https://catalog.example/catalog?limit=1'));
  process.stdout.write('\\n__RESULT__' + JSON.stringify({ status: response.status, body: await response.json() }));
} finally {
  await webHandler.dispose();
}`,
      ],
      { cwd: path.join(dir, 'verticals/catalog'), encoding: 'utf-8' },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const response = JSON.parse(result.stdout.split('__RESULT__').at(-1) ?? '');
    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.items.map((item: { id: string }) => item.id),
      ['starter-catalog'],
    );
  }, 'um-rest-serve-');
});
