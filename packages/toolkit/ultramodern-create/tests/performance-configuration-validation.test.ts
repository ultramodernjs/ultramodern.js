import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('performance configuration validation never claims runtime performance', () => {
  const workspaceRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'performance-configuration-validation-'),
  );
  const appPath = 'apps/shell-super-app';
  const topologyPath = path.join(
    workspaceRoot,
    'topology/reference-topology.json',
  );
  fs.mkdirSync(path.dirname(topologyPath), { recursive: true });
  fs.writeFileSync(
    topologyPath,
    `${JSON.stringify({
      schemaVersion: 1,
      shell: {
        id: 'shell-super-app',
        kind: 'shell',
        path: appPath,
        cloudflare: {
          compatibilityFlags: ['nodejs_compat'],
          routes: { ssr: '/en' },
          qualityGates: { assets: { cacheControlRequiredForCss: true } },
        },
      },
      verticals: [],
    })}\n`,
  );

  try {
    const modernConfigPath = path.join(
      workspaceRoot,
      appPath,
      'modern.config.ts',
    );
    fs.mkdirSync(path.dirname(modernConfigPath), { recursive: true });
    fs.writeFileSync(modernConfigPath, 'tanstackRouterPlugin();\n');
    const scriptPath = path.resolve(
      __dirname,
      '../templates/workspace-scripts/ultramodern-performance-readiness.mjs',
    );
    execFileSync(process.execPath, [scriptPath], {
      cwd: workspaceRoot,
      encoding: 'utf8',
    });
    const report = JSON.parse(
      fs.readFileSync(
        path.join(
          workspaceRoot,
          '.codex/reports/performance-readiness/ultramodern-performance-readiness.json',
        ),
        'utf8',
      ),
    );
    assert.equal(report.result, 'configuration-valid');
    assert.equal(report.runtimeMeasurement.performed, false);
    const runtimeSourcePath = path.join(
      workspaceRoot,
      'apps/shell-super-app/src/modern.runtime.ts',
    );
    fs.mkdirSync(path.dirname(runtimeSourcePath), { recursive: true });
    fs.writeFileSync(
      runtimeSourcePath,
      "window.addEventListener('unload', () => undefined);\n",
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [scriptPath], {
          cwd: workspaceRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      /bfcache static configuration invariant failed/u,
    );

    const readinessConfigPath = path.join(
      workspaceRoot,
      'scripts/ultramodern-performance-readiness.config.mjs',
    );
    fs.mkdirSync(path.dirname(readinessConfigPath), { recursive: true });
    fs.writeFileSync(
      readinessConfigPath,
      "export default { failOn: 'never' };\n",
    );
    execFileSync(process.execPath, [scriptPath], {
      cwd: workspaceRoot,
      encoding: 'utf8',
    });
    const invalidReport = JSON.parse(
      fs.readFileSync(
        path.join(
          workspaceRoot,
          '.codex/reports/performance-readiness/ultramodern-performance-readiness.json',
        ),
        'utf8',
      ),
    );
    assert.equal(invalidReport.result, 'configuration-invalid');
    assert.equal(
      invalidReport.apps[0].signals.find(
        (signal: { id: string }) => signal.id === 'bfcache',
      ).status,
      'configuration-invalid',
    );
  } finally {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test('API-only performance validation requires readiness and Node compatibility without UI routes', () => {
  const workspaceRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'performance-api-only-validation-'),
  );
  const topologyPath = path.join(
    workspaceRoot,
    'topology/reference-topology.json',
  );
  const scriptPath = path.resolve(
    __dirname,
    '../templates/workspace-scripts/ultramodern-performance-readiness.mjs',
  );
  const routes: { apiReadiness?: string; ssr?: string; rpc?: string } = {
    apiReadiness: '/inventory-api/inventory/readiness',
  };
  const api: { runtime: string; protocol?: 'rpc' } = { runtime: 'effect' };
  const cloudflare = {
    compatibilityFlags: ['nodejs_compat'],
    routes,
    qualityGates: { assets: { cacheControlRequiredForCss: true } },
  };
  const topology = {
    schemaVersion: 1,
    shell: {
      id: 'shell',
      path: 'apps/shell',
      moduleFederation: { exposes: [] as string[] },
      cloudflare: {
        ...cloudflare,
        routes: { ssr: '/en' } as { ssr: string; mfManifest?: string },
      },
    },
    verticals: [
      {
        id: 'inventory',
        kind: 'vertical',
        surfaceProfile: 'api-only',
        renderer: 'none',
        path: 'verticals/inventory',
        api,
        cloudflare,
      },
    ],
  };
  const writeTopology = () => {
    fs.mkdirSync(path.dirname(topologyPath), { recursive: true });
    fs.writeFileSync(topologyPath, `${JSON.stringify(topology)}\n`);
  };
  const run = () =>
    execFileSync(process.execPath, [scriptPath], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  try {
    // A headless unit has no router, so its config declares only the BFF.
    const writeConfig = (appPath: string, source: string) => {
      const configPath = path.join(workspaceRoot, appPath, 'modern.config.ts');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, source);
    };
    writeConfig('apps/shell', 'tanstackRouterPlugin();\n');
    writeConfig('verticals/inventory', 'bffPlugin();\n');
    writeTopology();
    run();
    const report = JSON.parse(
      fs.readFileSync(
        path.join(
          workspaceRoot,
          '.codex/reports/performance-readiness/ultramodern-performance-readiness.json',
        ),
        'utf8',
      ),
    );
    assert.equal(report.result, 'configuration-valid');
    const inventory = report.apps.find(
      (app: { id: string }) => app.id === 'inventory',
    );
    assert.deepEqual(
      inventory.signals.find(
        (signal: { id: string }) => signal.id === 'cloudflare-ssr-cache-hints',
      ).evidence,
      ['api-readiness-route-present', 'ui-routes-absent', 'nodejs-compat'],
    );
    assert.deepEqual(
      inventory.signals.find(
        (signal: { id: string }) => signal.id === 'save-data-behavior',
      ).evidence,
      ['ui-router-absent', 'runtime-save-data-behavior-not-measured'],
    );
    // A UI unit still has to declare its router.
    writeConfig('apps/shell', 'bffPlugin();\n');
    assert.throws(
      run,
      /save-data-behavior static configuration invariant failed/u,
    );
    writeConfig('apps/shell', 'tanstackRouterPlugin();\n');

    // Only a unit that exposes modules has to declare its browser manifest.
    topology.shell.moduleFederation.exposes.push('./Page');
    writeTopology();
    assert.throws(
      run,
      /cloudflare-ssr-cache-hints static configuration invariant failed/u,
    );
    topology.shell.cloudflare.routes.mfManifest = '/mf-manifest.json';
    writeTopology();
    run();

    delete cloudflare.routes.apiReadiness;
    writeTopology();
    assert.throws(
      run,
      /cloudflare-ssr-cache-hints static configuration invariant failed/u,
    );
    cloudflare.routes.apiReadiness = '/inventory-api/inventory/readiness';
    cloudflare.routes.ssr = '/en';
    writeTopology();
    assert.throws(
      run,
      /cloudflare-ssr-cache-hints static configuration invariant failed/u,
    );
    delete cloudflare.routes.ssr;
    cloudflare.compatibilityFlags = [];
    writeTopology();
    assert.throws(
      run,
      /cloudflare-ssr-cache-hints static configuration invariant failed/u,
    );

    cloudflare.compatibilityFlags = ['nodejs_compat'];
    api.protocol = 'rpc';
    cloudflare.routes = {
      rpc: '/inventory-api/inventory/rpc',
    };
    writeTopology();
    run();
    const rpcReport = JSON.parse(
      fs.readFileSync(
        path.join(
          workspaceRoot,
          '.codex/reports/performance-readiness/ultramodern-performance-readiness.json',
        ),
        'utf8',
      ),
    );
    assert.equal(rpcReport.result, 'configuration-valid');
    assert.deepEqual(
      rpcReport.apps
        .find((app: { id: string }) => app.id === 'inventory')
        .signals.find(
          (signal: { id: string }) =>
            signal.id === 'cloudflare-ssr-cache-hints',
        ).evidence,
      ['rpc-route-present', 'ui-routes-absent', 'nodejs-compat'],
    );
    delete cloudflare.routes.rpc;
    cloudflare.routes.apiReadiness = '/inventory-api/inventory/readiness';
    writeTopology();
    assert.throws(
      run,
      /cloudflare-ssr-cache-hints static configuration invariant failed/u,
    );
  } finally {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});
