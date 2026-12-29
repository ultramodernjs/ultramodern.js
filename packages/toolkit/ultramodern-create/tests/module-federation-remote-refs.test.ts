import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createRemoteManifestUrl } from '@modern-js/app-tools-extensions/config';
import {
  inspectModuleFederationConfigSource,
  resolveBrowserFederationDemand,
} from '@modern-js/app-tools-extensions/module-federation-config';
import { transformSync } from 'esbuild';
import {
  addUltramodernVertical,
  generateUltramodernWorkspace,
} from '../src/ultramodern-workspace';
import {
  createVerticalDescriptor,
  shellApp,
} from '../src/ultramodern-workspace/descriptors';
import {
  createAppModernConfig,
  createModuleFederationRemotesConfig,
  createModuleFederationRemoteUrlHelpers,
  createRemoteModuleFederationConfig,
  createSharedModuleFederationConfig,
  createShellModuleFederationConfig,
} from '../src/ultramodern-workspace/module-federation';
import {
  createWorkspaceAppPackageScripts,
  createWorkspaceRootPackageScripts,
} from '../src/ultramodern-workspace/workspace-script-plan';

function evaluateGeneratedRemoteManifestUrl(
  helpers: string,
  env: Record<string, string | undefined>,
  expression = `createRemoteManifestUrl({
    manifestEnv: 'VERTICAL_CATALOG_MF_MANIFEST',
    mfName: 'verticalCatalog',
    port: 4101,
    publicUrlEnv: 'VERTICAL_CATALOG_PUBLIC_URL',
    workerName: 'tractor-store-catalog',
  })`,
  from = import.meta.url,
) {
  const executableHelpers = transformSync(
    `${helpers}\nmodule.exports = ${expression};`,
    {
      format: 'cjs',
      loader: 'ts',
      target: 'node20',
      define: { 'import.meta.url': JSON.stringify(from) },
    },
  ).code;
  const module = { exports: undefined as unknown };
  const names = new Set([
    ...Object.keys(env),
    'MODERN_ARGV',
    'NODE_ENV',
    'MODERNJS_DEPLOY',
    'VERTICAL_CATALOG_MF_MANIFEST',
    'VERTICAL_CATALOG_PUBLIC_URL',
    'ULTRAMODERN_PUBLIC_URL_CATALOG',
    'VERTICAL_CATALOG_PORT',
    'ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN',
  ]);
  const previous = new Map([...names].map(name => [name, process.env[name]]));
  try {
    for (const name of names) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    vm.runInNewContext(executableHelpers, {
      module,
      exports: module.exports,
      require(specifier: string) {
        assert.equal(specifier, '@modern-js/app-tools-extensions/config');
        return { createRemoteManifestUrl };
      },
    });
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  return module.exports;
}

test('root and app builds compile locally; node:build stages a fresh strict release', () => {
  const catalog = createVerticalDescriptor('catalog', 5190, {
    preset: 'ui-only',
  });
  const checkout = {
    ...createVerticalDescriptor('checkout', 5191),
    verticalRefs: ['catalog'],
  };
  const shell = { ...shellApp, verticalRefs: ['catalog'] };
  const remotes = [catalog, checkout];
  const root = createWorkspaceRootPackageScripts(remotes, {
    shells: [shell, { ...shell, directory: 'apps/admin' }],
  });
  for (const script of ['build', 'node:build'] as const) {
    const steps = root[script]!.split(' && ');
    assert.match(
      steps[0]!,
      /--build packages\/shared-contracts\/tsconfig.json/u,
    );
    assert.match(
      steps[2]!,
      /--emit --project verticals\/catalog\/tsconfig.json/u,
    );
    assert.deepEqual(steps.slice(3), [
      `pnpm -r --filter "./verticals/*" run ${script}`,
      `pnpm --filter "./apps/shell-super-app" run ${script}`,
      `pnpm --filter "./apps/admin" run ${script}`,
      'pnpm mf:types',
      'pnpm performance:readiness',
    ]);
  }
  for (const app of [
    shell,
    catalog,
    checkout,
    createVerticalDescriptor('api', 5192, { preset: 'api-only' }),
  ]) {
    const scripts = createWorkspaceAppPackageScripts(app);
    assert.doesNotMatch(scripts.build!, /ultramodern deploy/u);
    assert.match(
      scripts.build!,
      /ultramodern build --deploy-target node --workspace-local && /u,
    );
    assert.match(
      scripts['node:build']!,
      /ultramodern build --deploy-target node && .*ultramodern deploy --skip-build --deploy-target node$/u,
    );
    assert.doesNotMatch(scripts['cloudflare:build']!, /--workspace-local/u);
  }
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'um-workspace-ports-'));
  try {
    fs.mkdirSync(path.join(rootDir, 'topology/local-overlays'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(rootDir, 'topology/reference-topology.json'),
      '{}',
    );
    const overlayFile = path.join(
      rootDir,
      'topology/local-overlays/development.json',
    );
    const selectPort = (
      port: number,
      manifest = `http://localhost:${port}/mf-manifest.json`,
    ) =>
      fs.writeFileSync(
        overlayFile,
        JSON.stringify({
          ports: { catalog: port },
          manifests: { catalog: manifest },
        }),
      );
    for (const host of [shell, checkout]) {
      selectPort(catalog.port);
      const config = createModuleFederationRemotesConfig(
        'tractor-store',
        host,
        remotes,
      );
      const helpers = createModuleFederationRemoteUrlHelpers(host, remotes);
      const scripts = createWorkspaceAppPackageScripts(host);
      const address = (
        script: 'build' | 'node:build',
        env: Record<string, string> = {},
      ) => {
        const command = scripts[script]!.split(' && ').find(step =>
          step.startsWith('ultramodern build'),
        );
        return evaluateGeneratedRemoteManifestUrl(
          helpers,
          { MODERN_ARGV: `node ${command}`, NODE_ENV: 'production', ...env },
          `({ ${config} }).remotes.catalog`,
          pathToFileURL(
            path.join(rootDir, host.directory, 'module-federation.config.ts'),
          ).href,
        );
      };
      assert.equal(
        address('build'),
        'verticalCatalog@http://localhost:5190/mf-manifest.json',
      );
      selectPort(5274);
      assert.equal(
        address('build'),
        'verticalCatalog@http://localhost:5274/mf-manifest.json',
      );
      assert.equal(
        address('build', { VERTICAL_CATALOG_PORT: '6088' }),
        'verticalCatalog@http://localhost:6088/mf-manifest.json',
      );
      assert.throws(
        () => address('build', { VERTICAL_CATALOG_PORT: '65536' }),
        /invalid local port/u,
      );
      selectPort(5274, 'https://preview.example/custom.json');
      assert.equal(
        address('build'),
        'verticalCatalog@https://preview.example/custom.json',
      );
      for (const script of ['build', 'node:build'] as const) {
        assert.equal(
          address(script, {
            ULTRAMODERN_PUBLIC_URL_CATALOG: 'https://catalog.example',
          }),
          'verticalCatalog@https://catalog.example/mf-manifest.json',
        );
        assert.equal(
          address(script, {
            ULTRAMODERN_PUBLIC_URL_CATALOG: 'https://ignored.example',
            VERTICAL_CATALOG_MF_MANIFEST:
              'verticalCatalog@https://cdn.example/v2.json',
          }),
          'verticalCatalog@https://cdn.example/v2.json',
        );
      }
      assert.throws(
        () => address('node:build'),
        /localhost fallback is disabled/u,
      );
      assert.throws(
        () => address('node:build', { NODE_ENV: 'development' }),
        /localhost fallback is disabled/u,
      );
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('deploy and Cloudflare cannot use the local build flag', () => {
  for (const command of [
    'deploy --skip-build --deploy-target node',
    'build --deploy-target cloudflare',
    'build',
  ]) {
    assert.throws(
      () =>
        evaluateGeneratedRemoteManifestUrl(
          "import { createRemoteManifestUrl } from '@modern-js/app-tools-extensions/config';",
          {
            MODERN_ARGV: `node ultramodern ${command} --workspace-local`,
            NODE_ENV: 'development',
          },
        ),
      /requires build --deploy-target node/u,
    );
  }
});

test('browser demand includes exposed modules, consumers and authored runtime or dynamic options', () => {
  const empty = {
    name: 'website',
    remotes: [],
    exposes: {},
    shared: [],
    runtimePlugins: [],
  };
  assert.deepEqual(
    resolveBrowserFederationDemand({
      app: { moduleFederation: empty },
      config: empty,
    }),
    { enabled: false, producer: false, consumer: false },
  );
  assert.deepEqual(
    resolveBrowserFederationDemand({
      app: { moduleFederation: { ...empty, exposes: ['./Route', './Widget'] } },
    }),
    { enabled: true, producer: true, consumer: false },
  );
  assert.deepEqual(
    resolveBrowserFederationDemand({ app: { verticalRefs: ['website'] } }),
    { enabled: true, producer: false, consumer: true },
  );
  for (const config of [
    { shared: ['react'] },
    { runtimePlugins: ['./plugin.ts'] },
    { shareStrategy: 'loaded-first' },
    { exposes: { './Route': './route.tsx' } },
    { remotes: () => ({ website: 'dynamic' }) },
    () => ({ name: 'dynamic' }),
  ])
    assert.equal(resolveBrowserFederationDemand({ config }).enabled, true);
});

test('the same generated host registers native MF only after it has a consumer or authored demand', () => {
  const native = createRequire(import.meta.url)(
    '@module-federation/modern-js-v3',
  );
  const evaluate = (source: string, federation?: unknown) => {
    const module = { exports: { default: undefined as unknown } };
    const identity = (value: unknown) => value;
    const imports: Record<string, unknown> = {
      '@modern-js/ultramodern-app-tools': {
        defineConfig: identity,
        presetUltramodernWorkspace: identity,
      },
      '@module-federation/modern-js-v3': native,
      '@modern-js/app-tools-extensions/module-federation-config': {
        resolveBrowserFederationDemand,
      },
      '@modern-js/plugin-i18n': { i18nPlugin: () => ({ name: 'i18n' }) },
      '@modern-js/plugin-tanstack': {
        tanstackRouterPlugin: () => ({ name: 'router' }),
      },
      './src/routes/ultramodern-route-metadata': {
        ultramodernLocalisedUrls: {},
      },
      './module-federation.config': federation,
    };
    vm.runInNewContext(
      transformSync(source, {
        format: 'cjs',
        loader: 'ts',
        define: { 'import.meta.url': JSON.stringify(import.meta.url) },
      }).code,
      {
        module,
        exports: module.exports,
        require: (name: string) => imports[name],
      },
    );
    return module.exports.default;
  };
  const website = createVerticalDescriptor('website', 4101, {
    preset: 'ui-only',
  });
  const generated = (app: typeof shellApp, federation?: unknown) => {
    const config = evaluate(createAppModernConfig(app, false), federation) as {
      plugins: { name: string }[];
    };
    return config.plugins.filter(
      plugin => plugin.name === '@modern-js/plugin-module-federation',
    ).length;
  };
  const emptyHost = createShellModuleFederationConfig('demo', shellApp);
  assert.equal(generated(shellApp, evaluate(emptyHost)), 0);
  assert.equal(
    generated(shellApp, {
      name: 'host',
      remotes: { website: 'website@https://website.example/mf-manifest.json' },
    }),
    1,
  );
  assert.equal(generated(shellApp, { name: 'host', shared: ['react'] }), 1);
  assert.equal(generated(website), 1);
  const exposed = inspectModuleFederationConfigSource(
    createRemoteModuleFederationConfig('demo', website),
    website.directory,
    'module-federation.config.ts',
  );
  assert.deepEqual(exposed.exposes, ['./Route', './Widget']);
  assert.equal(exposed.dts.compilerInstance, 'effect-tsgo');
});

test('module federation remote refs fail closed when a configured vertical is missing', () => {
  const shellHost = {
    ...shellApp,
    verticalRefs: ['catalog'],
  };

  assert.throws(
    () => createModuleFederationRemotesConfig('tractor-store', shellHost, []),
    /Unknown remote vertical reference catalog for shell-super-app/,
  );
});

test('module federation remote refs treat blank Cloudflare workers subdomain as missing', () => {
  const catalog = createVerticalDescriptor('catalog', 4101);
  const shellHost = {
    ...shellApp,
    verticalRefs: [catalog.id],
  };
  const helpers = createModuleFederationRemoteUrlHelpers(shellHost, [catalog]);

  assert.throws(
    () =>
      evaluateGeneratedRemoteManifestUrl(helpers, {
        MODERNJS_DEPLOY: 'cloudflare',
        ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN: '   ',
      }),
    /Remote verticalCatalog:.*set VERTICAL_CATALOG_PUBLIC_URL \(localhost fallback is disabled/u,
  );
});

test('generated remotes use packaged address policy and preserve explicit refs', () => {
  const catalog = createVerticalDescriptor('catalog', 4101);
  const helpers = createModuleFederationRemoteUrlHelpers(
    { ...shellApp, verticalRefs: [catalog.id] },
    [catalog],
  );
  for (const configured of [
    'https://cdn.example/manifest.json',
    'verticalCatalog@https://cdn.example/manifest.json',
  ]) {
    assert.equal(
      evaluateGeneratedRemoteManifestUrl(helpers, {
        NODE_ENV: 'production',
        VERTICAL_CATALOG_MF_MANIFEST: `  ${configured}  `,
        VERTICAL_CATALOG_PUBLIC_URL: 'https://ignored.example',
      }),
      configured,
    );
  }
  assert.equal(
    evaluateGeneratedRemoteManifestUrl(helpers, {
      NODE_ENV: 'production',
      VERTICAL_CATALOG_PUBLIC_URL: ' https://cdn.example/// ',
    }),
    'verticalCatalog@https://cdn.example/mf-manifest.json',
  );
  assert.equal(
    evaluateGeneratedRemoteManifestUrl(helpers, {
      NODE_ENV: 'production',
      MODERNJS_DEPLOY: 'cloudflare',
      ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN: ' team ',
    }),
    'verticalCatalog@https://tractor-store-catalog.team.workers.dev/mf-manifest.json',
  );
  assert.equal(
    evaluateGeneratedRemoteManifestUrl(helpers, { NODE_ENV: 'development' }),
    'verticalCatalog@http://localhost:4101/mf-manifest.json',
  );
  assert.throws(
    () =>
      evaluateGeneratedRemoteManifestUrl(helpers, { NODE_ENV: 'production' }),
    /localhost fallback is disabled outside designated local environments/u,
  );
});

test('generated federation modules import i18n specifiers that really resolve', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'um-mf-i18n-'));
  const workspaceDir = path.join(tempRoot, 'workspace');
  // Resolve through plugin-i18n itself so its package export map decides,
  // exactly as a consumer bundler would.
  const resolveAsConsumer = createRequire(
    path.resolve(__dirname, '../../../runtime/plugin-i18n/consumer-probe.cjs'),
  );
  try {
    await generateUltramodernWorkspace({
      targetDir: workspaceDir,
      packageName: 'mf-i18n-resolve-workspace',
      modernVersion: '3.2.1',
      enableTailwind: true,
      packageSource: { strategy: 'workspace' },
    });
    await addUltramodernVertical({
      workspaceRoot: workspaceDir,
      name: 'catalog',
      modernVersion: '3.2.1',
    });
    const specifiers = new Set<string>();
    for (const relativePath of [
      'src/federation-entry.tsx',
      'src/components/catalog-widget.tsx',
    ]) {
      const source = fs.readFileSync(
        path.join(workspaceDir, 'verticals/catalog', relativePath),
        'utf-8',
      );
      for (const match of source.matchAll(
        /from '(@modern-js\/plugin-i18n[^']*)'/gu,
      )) {
        assert(match[1]);
        specifiers.add(match[1]);
      }
    }
    assert.ok(specifiers.size > 0, 'exposed modules must consume plugin-i18n');
    for (const specifier of specifiers) {
      assert.doesNotThrow(
        () => resolveAsConsumer.resolve(specifier),
        `${specifier} must resolve from the plugin-i18n export map`,
      );
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('generated shared config shares both JSX runtimes as React singletons', () => {
  const { shared } = vm.runInNewContext(
    `({${createSharedModuleFederationConfig()}})`,
    {
      dependencies: {},
      pluginI18nVersion: 'i18n',
      pluginTanstackVersion: 'tanstack',
      reactDomVersion: 'react-dom',
      reactVersion: 'react',
      runtimeVersion: 'runtime',
    },
  );
  for (const request of ['react/jsx-runtime', 'react/jsx-dev-runtime']) {
    assert.deepEqual(
      { ...shared[request] },
      {
        requiredVersion: 'react',
        singleton: true,
        treeShaking: false,
      },
    );
  }
});
