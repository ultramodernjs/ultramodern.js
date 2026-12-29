#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { createOctaneWorkerFederationFixtures } from './fixtures.mjs';

/**
 * @typedef {import('./fixtures.mjs').WorkerService} WorkerService
 * @typedef {{host:WorkerService[],remoteA:WorkerService[]}} Services
 * @typedef {Required<Pick<import('@modern-js/app-tools-extensions/config').CloudflareWorkerServiceBindingConfig,'binding'|'service'|'fragments'>>} FragmentBinding
 * @typedef {{id:string,moduleFederationName:string,directory:string}} Coordinate
 * @typedef {{origins:string[],services:Services,dependencies:Record<string,string>}} Overlay
 */
/** @param {string} file */
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
/** @param {unknown} value */
const authoredJson = value =>
  JSON.stringify(value, (_key, entry) =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map(key => [key, entry[key]]),
        )
      : entry,
  );

/** These are ordinary authored import/service coordinates, never renderer identities. */
export const generatedWorkerCoordinates = Object.freeze({
  host: {
    id: 'shell-super-app',
    directory: 'apps/shell-super-app',
    moduleFederationName: 'shellSuperApp',
  },
  remotes: ['remote-a', 'remote-b'].map((id, index) => ({
    id,
    directory: `verticals/${id}`,
    moduleFederationName: `verticalRemote${Boolean(index) ? 'B' : 'A'}`,
    exposes: {
      './Route': './src/federation-entry.tsx',
      './Widget': `./src/components/${id}-widget.tsx`,
    },
  })),
});

export const generatedWorkerSharedCounter = Object.freeze({
  name: '@authored-worker/shared-counter',
  directory: 'packages/shared-counter',
  source: 'src/counter.tsx',
});

/** Let the public workspace topology own host bindings; author only the extra remote hop.
 * @param {{id:string}} app @param {Services} services */
export function generatedWorkerDeploymentInput(app, services) {
  const [first] = generatedWorkerCoordinates.remotes;
  assert(first);
  return {
    worker: {
      name: `proof-${app.id}`,
      ...(app.id === generatedWorkerCoordinates.host.id
        ? {}
        : {
            services: app.id === first.id ? services.remoteA : [],
          }),
      ssr: true,
    },
  };
}

/** Opt routes into current topology bindings; generation also reads this before remotes exist.
 * @param {{deploy?:{worker?:{services?:FragmentBinding[]}}}} config @param {{id:string,moduleFederationName:string}[]} remotes */
export function authorGeneratedWorkerRoutes(config, remotes) {
  if (remotes.length === 0) return config;
  const services = config.deploy?.worker?.services ?? [];
  for (const remote of remotes) {
    if (
      services.filter(service =>
        service.fragments?.some(fragment => fragment.remote === remote.id),
      ).length > 1
    )
      throw new Error(
        `Expected at most one topology-owned Worker binding for ${remote.id}.`,
      );
  }
  return {
    ...config,
    deploy: {
      ...config.deploy,
      worker: {
        ...config.deploy?.worker,
        services: services.map(service => {
          const remote = remotes.find(value =>
            service.fragments?.some(fragment => fragment.remote === value.id),
          );
          if (remote === undefined) return service;
          return {
            ...service,
            fragments: [
              ...(service.fragments ?? []),
              {
                boundaryId: remote.moduleFederationName,
                expose: './Route',
                path: '/{locale}/_mf/fragment/route',
                remote: remote.id,
              },
            ],
          };
        }),
      },
    },
  };
}

/** Emit the complete authored build config used by the installed Worker proof.
 * @param {{id:string}} app @param {Services} services */
export function generatedWorkerConfig(app, services) {
  const remotes =
    app.id === generatedWorkerCoordinates.host.id
      ? generatedWorkerCoordinates.remotes.map(
          ({ id, moduleFederationName }) => ({ id, moduleFederationName }),
        )
      : [];
  return `import { defineConfig, i18nPlugin, presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';\n${authorGeneratedWorkerRoutes.toString().replace('(config, remotes)', '(config: ReturnType<typeof presetUltramodernWorkspace>, remotes: Array<{ id: string; moduleFederationName: string }>)')}\nconst config = presetUltramodernWorkspace({ deploy: ${authoredJson(generatedWorkerDeploymentInput(app, services))}, plugins: [i18nPlugin({ localeDetection: { fallbackLanguage: 'en', languages: ['en', 'cs'] } })], renderer: 'octane', server: { ssr: true }, source: { mainEntryName: 'main' } }, { appId: ${JSON.stringify(app.id)}, deployTarget: 'cloudflare', from: import.meta.url });\nexport default defineConfig(authorGeneratedWorkerRoutes(config, ${authoredJson(remotes)}));\n`;
}

/** CodeSmith calls this while authoring, before the generator captures native identities.
 * @param {Overlay & {operation:string,outputWorkspaceRoot:string,generatedApp:Coordinate & {renderer:string,packageName:string}}} config */
export function authorGeneratedWorkerApplication(config) {
  const { outputWorkspaceRoot, generatedApp, origins, services, dependencies } =
    config;
  assert.equal(generatedApp.renderer, 'octane');
  const coordinates = [
    generatedWorkerCoordinates.host,
    ...generatedWorkerCoordinates.remotes,
  ];
  const selected = coordinates.find(app => app.id === generatedApp.id);
  assert(
    selected,
    'The public generator returned an undeclared proof application.',
  );
  for (const key of /** @type {const} */ ([
    'directory',
    'moduleFederationName',
  ]))
    assert.equal(
      generatedApp[key],
      selected[key],
      `The generated ${key} differs from the authored topology.`,
    );
  const manifest = readJson(
    path.join(outputWorkspaceRoot, generatedApp.directory, 'package.json'),
  );
  /** @template {Coordinate} T @param {T} coordinate */
  const descriptor = coordinate => ({
    ...coordinate,
    renderer: 'octane',
    packageName:
      coordinate.id === generatedApp.id
        ? generatedApp.packageName
        : `@authored-coordinate/${coordinate.id}`,
    manifest:
      coordinate.id === generatedApp.id
        ? manifest
        : {
            name: `@authored-coordinate/${coordinate.id}`,
            modernjs: { appId: coordinate.id },
          },
  });
  const fixtures = createOctaneWorkerFederationFixtures({
    host: descriptor(generatedWorkerCoordinates.host),
    remotes: generatedWorkerCoordinates.remotes.map(descriptor),
    remoteOrigins: origins.slice(1),
    services: services.host,
    remoteServices: { 'remote-a': services.remoteA },
    dependencies: {
      ...manifest.dependencies,
      ...dependencies,
      [generatedWorkerSharedCounter.name]: 'workspace:*',
    },
    sharedCounterPackage: generatedWorkerSharedCounter.name,
  });
  const application = fixtures.applications.find(
    item => item.app.id === generatedApp.id,
  );
  assert(application);
  // Keep the public generator's dependency, strict TypeScript and identity projections.
  // Only authored app input enters its normal overlay/finalization pipeline.
  for (const [relative, contents] of Object.entries(application.files)) {
    if (relative === 'package.json' || relative === 'tsconfig.json') continue;
    const destination = path.join(
      outputWorkspaceRoot,
      generatedApp.directory,
      relative === 'src/modern-app-env.d.ts'
        ? 'src/worker-proof-env.d.ts'
        : relative,
    );
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const authoredConfig =
      relative === 'modern.config.ts'
        ? generatedWorkerConfig(selected, services)
        : contents;
    fs.writeFileSync(destination, authoredConfig);
  }
  const sharedRoot = path.join(
    outputWorkspaceRoot,
    generatedWorkerSharedCounter.directory,
  );
  const shared = path.join(sharedRoot, generatedWorkerSharedCounter.source);
  if (config.operation === 'workspace') {
    const modelRoot = path.join(
      outputWorkspaceRoot,
      'packages/shared-contracts',
    );
    const modelManifest = readJson(path.join(modelRoot, 'package.json'));
    const modelTsconfig = readJson(path.join(modelRoot, 'tsconfig.json'));
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, fixtures.shared['Counter.tsx']);
    fs.writeFileSync(
      path.join(sharedRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: generatedWorkerSharedCounter.name,
          version: '0.0.0',
          private: true,
          type: 'module',
          exports: { '.': `./${generatedWorkerSharedCounter.source}` },
          scripts: { typecheck: modelManifest.scripts.typecheck },
          dependencies: {
            octane: manifest.dependencies.octane ?? dependencies['octane'],
          },
          devDependencies: modelManifest.devDependencies,
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(
      path.join(sharedRoot, 'tsconfig.json'),
      `${JSON.stringify(
        {
          ...modelTsconfig,
          compilerOptions: {
            ...modelTsconfig.compilerOptions,
            outDir:
              '../../node_modules/.cache/tsgo/declarations/packages__shared-counter',
            tsBuildInfoFile:
              '../../node_modules/.cache/tsgo/packages__shared-counter.tsbuildinfo',
            jsx: 'preserve',
            jsxImportSource: 'octane',
            types: [],
          },
          tsrx: { compiler: 'octane/compiler/volar', platform: 'web' },
          include: ['src'],
        },
        null,
        2,
      )}\n`,
    );
  } else {
    assert.equal(config.operation, 'vertical');
    assert(
      fs.statSync(shared).isFile(),
      'The workspace must already own its Counter source.',
    );
  }
  const appTsconfigPath = path.join(
    outputWorkspaceRoot,
    generatedApp.directory,
    'tsconfig.json',
  );
  const appTsconfig = readJson(appTsconfigPath);
  const sharedReference = path.posix.relative(
    generatedApp.directory,
    generatedWorkerSharedCounter.directory,
  );
  fs.writeFileSync(
    appTsconfigPath,
    `${JSON.stringify(
      {
        ...appTsconfig,
        references: [
          ...(appTsconfig.references ?? []).filter(
            /** @param {{path:string}} reference */ reference =>
              reference.path !== sharedReference,
          ),
          { path: sharedReference },
        ],
      },
      null,
      2,
    )}\n`,
  );
  const addedDependencies = {
    ...manifest.dependencies,
    [generatedWorkerSharedCounter.name]: 'workspace:*',
  };
  for (const name of [
    '@modern-js/renderer-core',
    '@modern-js/i18n-runtime-extensions',
    'i18next',
  ]) {
    assert(dependencies[name], `The installed candidate is missing ${name}.`);
    if (Boolean(addedDependencies[name])) {
      const declared = addedDependencies[name];
      let resolved = declared;
      if (declared.startsWith('catalog:') === true) {
        const workspace = parseYaml(
          fs.readFileSync(
            path.join(outputWorkspaceRoot, 'pnpm-workspace.yaml'),
            'utf8',
          ),
        );
        const catalog = declared.slice('catalog:'.length);
        resolved = Boolean(catalog)
          ? workspace.catalogs?.[catalog]?.[name]
          : workspace.catalog?.[name];
      }
      assert.equal(
        resolved,
        dependencies[name],
        `Generated ${name} must resolve to the authenticated candidate request.`,
      );
    } else addedDependencies[name] = dependencies[name];
  }
  fs.writeFileSync(
    path.join(outputWorkspaceRoot, generatedApp.directory, 'package.json'),
    `${JSON.stringify({ ...manifest, dependencies: addedDependencies }, null, 2)}\n`,
  );
}

/** Run only the installed generator's public API. No generated path is rewritten afterward.
 * @param {Overlay & {workspaceRoot:string,generatorConsumerRoot:string,generatorName:string,overlayRoot:string,version:string,targetScope:string}} input */
export async function generateWorkerWorkspace(input) {
  assert(
    !fs.existsSync(input.workspaceRoot),
    'Generate into a fresh owned workspace.',
  );
  const request = createRequire(
    path.join(input.generatorConsumerRoot, 'package.json'),
  );
  const apiEntry = request.resolve(
    `${input.generatorName}/ultramodern-workspace`,
  );
  const imported = await import(pathToFileURL(apiEntry).href);
  const api = imported.default ?? imported;
  const overlay = [
    {
      generator: input.overlayRoot,
      config: {
        origins: input.origins,
        services: input.services,
        dependencies: input.dependencies,
      },
    },
  ];
  const options = {
    modernVersion: input.version,
    overlays: overlay,
    packageSource: {
      strategy: 'install',
      modernPackageVersion: input.version,
      aliasScope: input.targetScope,
      aliasPackageNamePrefix: 'modern-js-',
    },
  };
  const host = await api.generateUltramodernWorkspace({
    ...options,
    targetDir: input.workspaceRoot,
    packageName: 'generated-worker-federation',
    renderer: 'octane',
    generateAgentFiles: false,
    enableTailwind: false,
  });
  const remoteA = await api.addUltramodernVertical({
    ...options,
    workspaceRoot: input.workspaceRoot,
    name: 'remote-a',
    horizontalRemote: true,
    enableTailwind: false,
  });
  const remoteB = await api.addUltramodernVertical({
    ...options,
    workspaceRoot: input.workspaceRoot,
    name: 'remote-b',
    horizontalRemote: true,
    enableTailwind: false,
  });
  const applications = [host, remoteA, remoteB].map((result, index) => {
    assert.equal(result.operation, index !== 0 ? 'vertical' : 'workspace');
    assert.deepEqual(result.warnings, []);
    assert.equal(result.createdApps.length, 1);
    const app = result.createdApps[0];
    assert.equal(app.renderer, 'octane');
    const coordinate = [
      generatedWorkerCoordinates.host,
      ...generatedWorkerCoordinates.remotes,
    ][index];
    assert(coordinate);
    for (const key of /** @type {const} */ ([
      'id',
      'directory',
      'moduleFederationName',
    ]))
      assert.equal(app[key], coordinate[key], `Unexpected generated ${key}.`);
    const artifact = readJson(
      path.join(
        input.workspaceRoot,
        app.directory,
        'shared/ultramodern-build.json',
      ),
    );
    assert.equal(artifact.surfaces.ui.rendererIdentity.renderer, 'octane');
    return {
      ...app,
      buildIdentity: artifact.surfaces.ui.rendererIdentity,
      manifest: readJson(
        path.join(input.workspaceRoot, app.directory, 'package.json'),
      ),
    };
  });
  return {
    origins: input.origins,
    applications,
    operations: [host, remoteA, remoteB].map(result => ({
      operation: result.operation,
      createdApps: result.createdApps,
      warnings: result.warnings,
    })),
  };
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  assert.equal(
    process.argv.length,
    3,
    'Usage: node generated.mjs <owned-generation-input.json>',
  );
  assert(process.argv[2]);
  const input = readJson(process.argv[2]);
  const result = await generateWorkerWorkspace(input);
  fs.writeFileSync(input.resultPath, `${JSON.stringify(result, null, 2)}\n`, {
    flag: 'wx',
  });
}
