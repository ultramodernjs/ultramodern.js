import fs from 'node:fs';
import path from 'node:path';
import { yaml } from '@modern-js/utils';
import {
  assertReleaseCohortAliasRequest,
  hasCreateReleaseCohort,
  isCreatePackageSourceCheckout,
  readCreateReleaseCohort,
} from '../../ultramodern-release-cohort';
import {
  readNativeArtifacts,
  readSupportArtifacts,
  type SupportArtifacts,
} from '../package-source';
import {
  ULTRAMODERN_WORKSPACE_POLICY,
  workspaceSupportPackageExtensions,
} from '../policy';
import { nativeRegistryVersion } from '../versions';
import { assertCompilerArchitecture } from './architecture';
import { sameJson } from './assertions';
import {
  assertNativeRendererSourceSurface,
  assertRendererDependencies,
  assertRendererProjection,
  assertWorkspaceRootToolingDependencies,
  validateApiOnlySourceSurface,
} from './renderer';

export { validateApiOnlySourceSurface } from './renderer';

import type { JsonRecord, WorkspaceValidationContract } from './types';

function assert(condition: unknown, message: string): asserts condition {
  if (Boolean(condition) === false) throw new Error(message);
}

function record(value: unknown, label: string): JsonRecord {
  assert(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `${label} must be an object`,
  );
  return value as JsonRecord;
}

function entries(value: unknown, label: string): JsonRecord[] {
  assert(Array.isArray(value), `${label} must be an array`);
  return value.map((entry, index) => record(entry, `${label}[${index}]`));
}

function distinct(values: string[], label: string) {
  assert(
    new Set(values).size === values.length,
    `${label} contains duplicate entries`,
  );
}

function requiredFile(root: string, relative: string, label: string): void {
  assert(
    fs.existsSync(path.join(root, relative)),
    `${label} is missing: ${relative}`,
  );
}

function developmentUrl(
  value: unknown,
  port: number,
  label: string,
  generatedPath?: string,
): URL {
  assert(typeof value === 'string', `${label} must be a URL`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a URL`);
  }
  assert(
    ['http:', 'https:'].includes(parsed.protocol) && parsed.hostname.length > 0,
    `${label} must be an HTTP URL`,
  );
  if (
    generatedPath !== undefined &&
    generatedPath.length > 0 &&
    parsed.pathname === generatedPath &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  )
    assert(
      Number(parsed.port) === port,
      `${label} must use the app development port ${port}`,
    );
  return parsed;
}

function safePath(root: string, relative: unknown, label: string): string {
  assert(
    typeof relative === 'string' &&
      relative.length > 0 &&
      !path.isAbsolute(relative),
    `${label} must be a relative path`,
  );
  const resolved = path.resolve(root, relative);
  assert(
    resolved.startsWith(`${path.resolve(root)}${path.sep}`),
    `${label} leaves the workspace`,
  );
  const realRoot = fs.realpathSync(root);
  const real = fs.realpathSync(resolved);
  assert(
    real.startsWith(`${realRoot}${path.sep}`),
    `${label} resolves outside the workspace`,
  );
  return resolved;
}

export function validateApiClientExports(
  root: string,
  appPath: string,
  appId: string,
  exports: JsonRecord | undefined,
): void {
  const clients = ['./api/client', './api/rpc-client']
    .map(key => exports?.[key])
    .filter(value => value !== undefined);
  assert(clients.length > 0, `${appId} must export its API client`);
  for (const client of clients) {
    assert(
      typeof client === 'string' &&
        client.startsWith('./') &&
        !client.split(/[\\/]/u).includes('..') &&
        /\.[cm]?[jt]sx?$/u.test(client),
      `${appId} must export its API client from an app-owned source module`,
    );
    assert(
      fs.existsSync(path.join(root, appPath, client)),
      `${appId} API client is missing: ${client}`,
    );
    const clientFile = safePath(
      path.join(root, appPath),
      client,
      `${appId} API client`,
    );
    assert(
      fs.statSync(clientFile).isFile(),
      `${appId} API client must be a file`,
    );
  }
}

export function validateBackendFederationEntrypoints(
  root: string,
  appPath: string,
  appId: string,
): void {
  for (const relative of [
    'backend-federation.config.ts',
    'api/index.ts',
    'api/effect-api.ts',
  ])
    requiredFile(root, `${appPath}/${relative}`, `${appId} API surface`);
}

type ExactVersion = { text: string; parts: [number, number, number] };

function exactVersion(value: unknown): ExactVersion | undefined {
  if (
    typeof value !== 'string' ||
    !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u.test(value)
  ) {
    return undefined;
  }
  const [major, minor, patch] = value.split('.');
  return { text: value, parts: [Number(major), Number(minor), Number(patch)] };
}

function compareVersions(a: ExactVersion, b: ExactVersion): number {
  for (const index of [0, 1, 2] as const) {
    const part = a.parts[index];
    const other = b.parts[index];
    if (part < other) return -1;
    if (part > other) return 1;
  }
  return 0;
}

/** Whether a selector range admits only versions of one major (>=1). */
function rangeConfinedToMajor(
  range: string | undefined,
  major: number,
): boolean {
  if (range === undefined || major < 1) return false;
  const text = range.trim();
  const shorthand = /^[\^~]?(\d+)(?:\.(?:\d+|x|\*)){0,2}$/u.exec(text);
  if (shorthand !== null) return Number(shorthand[1]) === major;
  const comparators = text.split(/\s+/u);
  if (
    comparators.length !== 2 ||
    comparators[0] === undefined ||
    comparators[1] === undefined
  )
    return false;
  const lower = /^>=?\s*(\d+)\.\d+\.\d+$/u.exec(comparators[0]);
  const upper = /^<(=?)\s*(\d+)\.(\d+)\.(\d+)$/u.exec(comparators[1]);
  if (lower === null || upper === null || Number(lower[1]) !== major)
    return false;
  const [, inclusive, upperMajor, upperMinor, upperPatch] = upper;
  return (
    Number(upperMajor) === major ||
    (inclusive === '' &&
      Number(upperMajor) === major + 1 &&
      upperMinor === '0' &&
      upperPatch === '0')
  );
}

/** Treat producer version corrections as floors and preserve non-version corrections exactly. */
export function assertWorkspaceDependencyOverrides(
  workspace: JsonRecord,
  rootManifest: JsonRecord = {},
): void {
  const overrides = record(
    workspace['overrides'],
    'Workspace dependency overrides',
  );
  const support = readSupportArtifacts(rootManifest);
  const required = ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides;
  const floorsByPackage = new Map<string, ExactVersion[]>();
  for (const [selector, specifier] of Object.entries(required)) {
    const floor = exactVersion(specifier);
    const actual = exactVersion(overrides[selector]);
    assert(
      Object.hasOwn(overrides, selector),
      `Workspace dependency override ${selector} must be present (producer correction: ${specifier})`,
    );
    assert(
      floor !== undefined
        ? actual !== undefined && compareVersions(actual, floor) >= 0
        : overrides[selector] === specifier,
      floor !== undefined
        ? `Workspace dependency override ${selector} must be an exact version at or above the producer floor ${specifier}`
        : `Workspace dependency override ${selector} must be ${specifier}`,
    );
    const name = selector.slice(0, selector.indexOf('@', 1));
    const floors = floorsByPackage.get(name) ?? [];
    if (floor !== undefined) floors.push(floor);
    floorsByPackage.set(name, floors);
  }
  const managed = [...floorsByPackage.keys()];
  // Match the final dependency target, allowing > inside semver ranges.
  // A managed parent such as braces@3>foo still targets unrelated foo.
  const managedSelector = new RegExp(
    `(?:^|>)\\s*(${managed.map(name => RegExp.escape(name)).join('|')})(?:@((?:[^>]|>(?=\\s*(?:=|\\d|v\\d)))*))?\\s*$`,
    'u',
  );
  for (const [selector, value] of Object.entries(overrides)) {
    if (Object.hasOwn(required, selector)) continue;
    const match = managedSelector.exec(selector);
    if (match === null || match[1] === undefined) continue;
    const [, name, range] = match;
    const version = exactVersion(value);
    const floors = floorsByPackage.get(name) ?? [];
    const ranked = [...floors].sort((a, b) => compareVersions(b, a));
    const sameMajor = ranked.find(
      target => target.parts[0] === version?.parts[0],
    );
    // A selector confined to a major the producer does not correct (for
    // example react-router@^7.0.0 when the producer corrects 8.x) cannot reach
    // a corrected edge, so it is the consumer's own in-major correction.
    if (
      version !== undefined &&
      sameMajor === undefined &&
      version.parts[0] < (ranked[0]?.parts[0] ?? 0) &&
      rangeConfinedToMajor(range, version.parts[0])
    )
      continue;
    const floor = sameMajor ?? ranked[0];
    assert(
      version !== undefined &&
        floor !== undefined &&
        compareVersions(version, floor) >= 0,
      floor !== undefined
        ? `Workspace dependency override ${selector} must be an exact version at or above the producer floor ${floor.text}`
        : `Workspace dependency override ${selector} has no exact-version producer floor and cannot be added`,
    );
  }
  if (support !== undefined) {
    const rootHosts = record(
      rootManifest['devDependencies'],
      'Root support host dependencies',
    );
    assert(
      rootHosts['rsbuild-plugin-dts'] ===
        support.packages['rsbuild-plugin-dts'].request,
      'Root support compiler host must use the exact descriptor request',
    );
    const extensions = record(
      workspace['packageExtensions'],
      'Workspace support package extensions',
    );
    for (const [selector, extension] of Object.entries(
      workspaceSupportPackageExtensions(support),
    ))
      assert(
        sameJson(extensions[selector], extension),
        `Workspace support package extension ${selector} must preserve its exact required host peer`,
      );
    assertSupportDependencyPolicies(workspace, support, 'workspace');
    assertSupportDependencyPolicies(rootManifest, support, 'root manifest');
  }
}

/** Keep support authority in direct hosts and the one exact compiler peer. */
export function assertSupportDependencyPolicies(
  manifest: JsonRecord,
  support: SupportArtifacts,
  label: string,
): void {
  const inspect = (value: unknown, prefix: string, override: boolean): void => {
    const policies = record(value, prefix);
    for (const [key, request] of Object.entries(policies)) {
      for (const [name, pin] of Object.entries(support.packages)) {
        // A target may be parent-scoped or dependency-type-scoped. Semver >
        // comparisons are not parent separators; match from the package name.
        const target =
          key
            .trim()
            .split(/>(?!\s*(?:=|\d|v\d))/u)
            .at(-1)
            ?.trim()
            .replace(/:(?:prod|dev|optional|peer)$/u, '') ?? '';
        const targetsName = new RegExp(
          `^${RegExp.escape(name)}(?:@|$)`,
          'u',
        ).test(target);
        const versionSeparator = target.indexOf('@', 1);
        const packagePattern =
          versionSeparator === -1 ? target : target.slice(0, versionSeparator);
        const wildcard =
          packagePattern.includes('*') &&
          new RegExp(
            `^${packagePattern.split('*').map(RegExp.escape).join('.*')}$`,
            'u',
          ).test(name);
        const alias =
          typeof request === 'string' && request.startsWith(`npm:${name}@`);
        if (!targetsName && !wildcard && !alias) continue;
        assert(
          !override &&
            key === name &&
            request === (nativeRegistryVersion(name) ?? pin.request),
          `${prefix}.${key} conflicts with the exact support policy`,
        );
      }
      if (request !== null && typeof request === 'object')
        inspect(request, `${prefix}.${key}`, override);
    }
  };
  const pnpm =
    manifest['pnpm'] === undefined
      ? {}
      : record(manifest['pnpm'], `${label}.pnpm`);
  for (const [prefix, policy] of [
    ['overrides', manifest['overrides']],
    ['resolutions', manifest['resolutions']],
    ['pnpm.overrides', pnpm['overrides']],
    ['catalog', manifest['catalog']],
    ['catalogs', manifest['catalogs']],
    ['pnpm.catalog', pnpm['catalog']],
    ['pnpm.catalogs', pnpm['catalogs']],
  ] as const) {
    if (policy !== undefined)
      inspect(policy, `${label}.${prefix}`, !prefix.includes('catalog'));
  }
  const requiredExtensions = workspaceSupportPackageExtensions(support);
  for (const [prefix, policy] of [
    ['packageExtensions', manifest['packageExtensions']],
    ['pnpm.packageExtensions', pnpm['packageExtensions']],
  ] as const) {
    if (policy === undefined) continue;
    for (const [selector, extension] of Object.entries(
      record(policy, `${label}.${prefix}`),
    )) {
      if (
        Object.hasOwn(requiredExtensions, selector) &&
        sameJson(extension, requiredExtensions[selector])
      )
        continue;
      inspect(extension, `${label}.${prefix}.${selector}`, true);
    }
  }
}

/** Validate authored workspace relationships without evaluating application config. */
export function validateWorkspace(
  root: string,
  expected: WorkspaceValidationContract,
): void {
  const readJson = (relative: string) =>
    record(
      JSON.parse(fs.readFileSync(safePath(root, relative, relative), 'utf8')),
      relative,
    );
  const topology = readJson('topology/reference-topology.json');
  const ownership = readJson('topology/ownership.json');
  const overlay = readJson('topology/local-overlays/development.json');
  const rootManifest = readJson('package.json');
  const support = readSupportArtifacts(rootManifest);
  const workspace = record(
    yaml.load(fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8')),
    'pnpm-workspace.yaml',
  );
  assertWorkspaceDependencyOverrides(workspace, rootManifest);
  const dependencyCatalogs = {
    catalog: record(workspace['catalog'] ?? {}, 'workspace catalog'),
    catalogs: record(workspace['catalogs'] ?? {}, 'workspace catalogs'),
  };
  for (const [label, value] of [
    ['topology', topology],
    ['ownership', ownership],
    ['overlay', overlay],
  ] as const) {
    assert(value['schemaVersion'] === 1, `${label} schemaVersion must be 1`);
  }
  assert(
    rootManifest['name'] === expected.packageScope,
    'Root package name disagrees with the workspace scope',
  );

  const shell = record(topology['shell'], 'topology.shell');
  const verticals = entries(topology['verticals'], 'topology.verticals');
  const shells = [
    shell,
    ...entries(topology['shells'] ?? [], 'topology.shells'),
  ];
  const apps = [...shells, ...verticals];
  const shared = entries(
    topology['sharedPackages'] ?? [],
    'topology.sharedPackages',
  );
  const owners = entries(ownership['owners'], 'ownership.owners');
  distinct(
    apps.map(app => app['id']),
    'topology app ids',
  );
  distinct(
    [...apps, ...shared].map(app => app['path']),
    'topology package paths',
  );
  distinct(
    shared.map(pkg => pkg['id']),
    'topology shared package ids',
  );
  distinct(
    owners.map(owner => owner['id']),
    'ownership ids',
  );
  assert(
    shared.length === expected.sharedPackages.length,
    'Shared package membership disagrees with canonical inputs',
  );
  for (const expectedShared of expected.sharedPackages) {
    const actual = shared.find(entry => entry['id'] === expectedShared.id);
    assert(
      actual?.['path'] === expectedShared.path &&
        actual?.['package'] === expectedShared.packageName,
      `${expectedShared.id} shared package identity disagrees with canonical inputs`,
    );
  }
  const expectedApps = new Map(expected.apps.map(app => [app.id, app]));
  assert(
    apps.length === expectedApps.size,
    'Topology app membership disagrees with canonical inputs',
  );
  const verticalIds = new Set(verticals.map(vertical => vertical['id']));
  const ids = new Set(apps.map(app => app['id']));
  for (const app of apps) {
    const input = expectedApps.get(app['id']);
    assert(input, `Unexpected topology app ${app['id']}`);
    assert(
      app['kind'] === input.kind,
      `${app['id']} kind disagrees with canonical inputs`,
    );
    // Structural-only contracts do not certify a renderer. Installed workspace
    // validation supplies the profile reconciled from the authored app config.
    const generation =
      input.validatesRendererProjection ||
      input.renderer === 'none' ||
      Object.hasOwn(app, 'rendererProfile')
        ? assertRendererProjection(app, input)
        : undefined;
    const nativeRenderer =
      generation !== undefined && generation.renderer !== 'react';
    assert(
      app['path'] === input.path,
      `${app['id']} path disagrees with canonical inputs`,
    );
    assert(
      app['package'] === input.packageName,
      `${app['id']} package identity disagrees with canonical inputs`,
    );
    const manifest = readJson(`${app['path']}/package.json`);
    assert(
      manifest['name'] === app['package'],
      `${app['id']} package name contradicts topology`,
    );
    assert(
      manifest['modernjs']?.appId === app['id'],
      `${app['id']} modernjs.appId contradicts topology`,
    );
    if (generation !== undefined || input.renderer === 'none') {
      assertRendererDependencies(
        manifest,
        generation?.renderer ?? 'none',
        generation,
        dependencyCatalogs,
      );
    }
    if (nativeRenderer) {
      assertNativeRendererSourceSurface(root, app, generation, manifest);
      if (!generation.capabilities.federation) {
        assert(
          !Object.hasOwn(overlay['manifests'] ?? {}, app['id']),
          `${app['id']} renderer does not support a Module Federation manifest`,
        );
      }
    }
    const owner = owners.find(candidate => candidate['id'] === app['id']);
    assert(
      owner?.['path'] === app['path'] &&
        owner?.['package'] === manifest['name'],
      `${app['id']} ownership identity contradicts topology and package.json`,
    );
    const refs =
      app['moduleFederation']?.verticalRefs ?? app['verticalRefs'] ?? [];
    assert(Array.isArray(refs), `${app['id']} verticalRefs must be an array`);
    distinct(refs, `${app['id']} verticalRefs`);
    for (const ref of refs)
      assert(
        verticalIds.has(ref),
        `${app['id']} references unknown vertical ${ref}`,
      );
    assert(
      JSON.stringify(refs) === JSON.stringify(input.verticalRefs),
      `${app['id']} verticalRefs disagree with canonical inputs`,
    );
    const nativeFederationConfigured =
      nativeRenderer &&
      (Boolean(app['moduleFederation']) ||
        refs.length > 0 ||
        Object.keys(input.exposes).length > 0 ||
        Object.hasOwn(overlay['manifests'] ?? {}, app['id']));
    if (nativeFederationConfigured && generation.capabilities.federation) {
      requiredFile(
        root,
        `${app['path']}/module-federation.config.ts`,
        `${app['id']} Module Federation config`,
      );
    }
    const port = overlay['ports']?.[app['id']];
    assert(
      Number.isInteger(port) && port > 0 && port < 65536,
      `${app['id']} has no development port`,
    );
    if (
      nativeRenderer &&
      generation.capabilities.federation &&
      app['kind'] === 'shell' &&
      Object.hasOwn(overlay['manifests'] ?? {}, app['id'])
    ) {
      developmentUrl(
        overlay['manifests'][app['id']],
        port,
        `${app['id']} MF manifest URL`,
        '/mf-manifest.json',
      );
    }
    requiredFile(
      root,
      `${app['path']}/modern.config.ts`,
      `${app['id']} Modern.js config`,
    );
    if (input.emitsUi && !nativeRenderer) {
      requiredFile(
        root,
        `${app['path']}/src/modern.runtime.ts`,
        `${app['id']} runtime`,
      );
    }
    requiredFile(
      root,
      `${app['path']}/shared/ultramodern-build.json`,
      `${app['id']} build stamp`,
    );
    if (!nativeRenderer || generation.capabilities.workers) {
      const cloudflare = record(app['cloudflare'], `${app['id']} cloudflare`);
      for (const field of ['workerName', 'publicUrlEnv'])
        assert(
          typeof cloudflare[field] === 'string' && cloudflare[field].length > 0,
          `${app['id']} cloudflare.${field} is required`,
        );
      const cloudflareRoutes = record(
        cloudflare['routes'],
        `${app['id']} cloudflare.routes`,
      );
      record(cloudflare['security'], `${app['id']} cloudflare.security`);
      record(
        cloudflare['qualityGates'],
        `${app['id']} cloudflare.qualityGates`,
      );
      if (app['kind'] === 'shell')
        assert(
          typeof cloudflareRoutes['ssr'] === 'string' &&
            cloudflareRoutes['ssr'].startsWith('/'),
          `${app['id']} cloudflare SSR route is required`,
        );
      if (input.emitsApi) {
        const routeKey =
          app['api']?.protocol === 'rpc' ? 'rpc' : 'apiReadiness';
        assert(
          typeof cloudflareRoutes[routeKey] === 'string' &&
            cloudflareRoutes[routeKey].startsWith('/'),
          `${app['id']} cloudflare API ${routeKey} route is required`,
        );
      }
    }
    if (
      input.emitsUi &&
      app['kind'] !== 'shell' &&
      (!nativeRenderer ||
        (generation.capabilities.federation && nativeFederationConfigured))
    ) {
      assert(
        typeof overlay['manifests']?.[app['id']] === 'string',
        `${app['id']} has no development MF manifest URL`,
      );
      developmentUrl(
        overlay['manifests'][app['id']],
        port,
        `${app['id']} MF manifest URL`,
        '/mf-manifest.json',
      );
      if (!nativeRenderer) {
        requiredFile(
          root,
          `${app['path']}/module-federation.config.ts`,
          `${app['id']} Module Federation config`,
        );
      }
      for (const [expose, relative] of Object.entries(input.exposes)) {
        assert(
          typeof relative === 'string' && relative.startsWith('./src/'),
          `${app['id']} ${expose} Module Federation expose must target a source file`,
        );
        assert(
          fs.existsSync(path.join(root, app['path'], relative)),
          `${app['id']} ${expose} Module Federation expose source ${relative} is missing`,
        );
      }
    }
    if (input.emitsApi)
      assert(
        typeof overlay['apis']?.[app['id']] === 'string',
        `${app['id']} has no development API URL`,
      );
    if (input.emitsApi && app['kind'] === 'vertical') {
      const apiUrl = developmentUrl(
        overlay['apis'][app['id']],
        port,
        `${app['id']} API URL`,
      );
      const serverExecution = record(
        overlay['serverExecution']?.[app['id']],
        `${app['id']} server execution`,
      );
      assert(
        serverExecution['apiBaseUrl'] === apiUrl.href.replace(/\/$/, ''),
        `${app['id']} server execution API URL disagrees with overlay`,
      );
      const backend = record(
        app['backendFederation'],
        `${app['id']} backendFederation`,
      );
      const node = record(
        backend['executionSurfaces']?.node,
        `${app['id']} backendFederation node`,
      );
      developmentUrl(
        node['manifestUrl'],
        port,
        `${app['id']} backend manifest URL`,
        '/backend-mf-manifest.json',
      );
      developmentUrl(
        node['containerEntry'],
        port,
        `${app['id']} backend container URL`,
        '/backendRemoteEntry.cjs',
      );
      validateBackendFederationEntrypoints(root, app['path'], app['id']);
      const apiExport = manifest['exports']?.['./api'];
      assert(
        typeof apiExport === 'string' && apiExport.startsWith('./shared/'),
        `${app['id']} must export its shared API contract`,
      );
      assert(
        fs.existsSync(path.join(root, app['path'], apiExport)),
        `${app['id']} shared API contract ${apiExport} is missing`,
      );
      validateApiClientExports(
        root,
        app['path'],
        app['id'],
        manifest['exports'],
      );
      const backendDelivery = record(
        backend['deliveryUnit'],
        `${app['id']} backendFederation.deliveryUnit`,
      );
      assert(
        backendDelivery['unitId'] === app['deliveryUnit']?.unitId &&
          backendDelivery['packageName'] === manifest['name'] &&
          backendDelivery['buildMarker'] === app['deliveryUnit']?.buildMarker,
        `${app['id']} backend federation delivery identity contradicts topology`,
      );
      assert(
        backend['versionBoundary']?.identityRoot === 'deliveryUnit' &&
          backend['versionBoundary']?.packageName === manifest['name'],
        `${app['id']} backend federation version boundary contradicts topology`,
      );
      assert(
        node['expected']?.unitId === app['deliveryUnit']?.unitId &&
          node['expected']?.buildMarker === app['deliveryUnit']?.buildMarker,
        `${app['id']} backend federation node identity contradicts topology`,
      );
      assert(
        serverExecution['deliveryUnit']?.unitId ===
          app['deliveryUnit']?.unitId &&
          serverExecution['deliveryUnit']?.buildMarker ===
            app['deliveryUnit']?.buildMarker,
        `${app['id']} server execution identity contradicts topology`,
      );
      assert(
        serverExecution['node']?.manifestUrl === node['manifestUrl'] &&
          serverExecution['node']?.containerEntry === node['containerEntry'],
        `${app['id']} server execution node endpoints contradict topology`,
      );
      if (Object.hasOwn(serverExecution['node'] ?? {}, 'expected'))
        assert(
          serverExecution['node'].expected?.unitId ===
            app['deliveryUnit']?.unitId &&
            serverExecution['node'].expected?.buildMarker ===
              app['deliveryUnit']?.buildMarker,
          `${app['id']} server execution node identity contradicts topology`,
        );
    }
    if (app['kind'] === 'vertical' && !input.emitsUi) {
      validateApiOnlySourceSurface(root, app);
    }
    if (app['kind'] === 'vertical' && !input.emitsApi) {
      assert(
        !Object.hasOwn(overlay['apis'] ?? {}, app['id']) &&
          !Object.hasOwn(overlay['serverExecution'] ?? {}, app['id']),
        `${app['id']} UI-only vertical must not declare API endpoints`,
      );
      assert(
        !Boolean(app['backendFederation']) && !Boolean(app['api']),
        `${app['id']} UI-only vertical must not declare a backend API`,
      );
      for (const relative of [
        'shared/api.ts',
        'shared/rpc.ts',
        'backend-federation.config.ts',
        'api/index.ts',
        'api/effect-api.ts',
        'api/backend-federation.ts',
        `src/api/${app['id']}-client.ts`,
        `src/api/${app['id']}-rpc-client.ts`,
      ])
        assert(
          !fs.existsSync(path.join(root, app['path'], relative)),
          `Unexpected ${app['path']}/${relative} for a ui-only unit`,
        );
    }
    const delivery = record(app['deliveryUnit'], `${app['id']} deliveryUnit`);
    assert(
      typeof delivery['unitId'] === 'string' &&
        delivery['unitId'].length > 0 &&
        delivery['packageName'] === manifest['name'],
      `${app['id']} delivery unit identity contradicts package.json`,
    );
    const build = readJson(`${app['path']}/shared/ultramodern-build.json`);
    assert(
      build['deliveryUnit']?.unitId === delivery['unitId'] &&
        build['deliveryUnit']?.packageName === manifest['name'] &&
        build['deliveryUnit']?.buildMarker === delivery['buildMarker'],
      `${app['id']} build identity contradicts topology`,
    );
    if (generation !== undefined) {
      assert(
        sameJson(
          build['surfaces']?.ui?.rendererProfile,
          app['rendererProfile'],
        ) &&
          sameJson(
            build['surfaces']?.ui?.routerBindings,
            app['routerBindings'],
          ) &&
          sameJson(
            build['surfaces']?.ui?.rendererIdentity,
            app['rendererIdentity'],
          ),
        `${app['id']} build renderer profile/identity contradicts topology`,
      );
    } else if (input.renderer === 'none') {
      assert(
        !Boolean(build['surfaces']?.ui),
        `${app['id']} headless build must omit its UI surface`,
      );
    }
  }
  for (const pkg of shared) {
    const manifest = readJson(`${pkg['path']}/package.json`);
    assert(
      manifest['name'] === pkg['package'],
      `${pkg['id']} shared package identity contradicts topology`,
    );
    assert(
      owners.some(
        owner =>
          owner['id'] === pkg['id'] &&
          owner['path'] === pkg['path'] &&
          owner['package'] === manifest['name'],
      ),
      `${pkg['id']} ownership identity contradicts package.json`,
    );
  }
  for (const owner of owners)
    assert(
      ids.has(owner['id']) || shared.some(pkg => pkg['id'] === owner['id']),
      `Ownership names unknown package ${owner['id']}`,
    );

  const catalogs = record(workspace['catalogs'] ?? {}, 'workspace catalogs');
  const catalog = record(catalogs['ultramodern'] ?? {}, 'ultramodern catalog');
  // Only catalog requests resolve through the release cohort; a workspace
  // generated with the workspace package source links every framework package
  // with workspace:* and needs no cohort.
  const producer = hasCreateReleaseCohort()
    ? readCreateReleaseCohort()
    : undefined;
  if (producer !== undefined) {
    const policies = [
      [
        'workspace overrides',
        record(workspace['overrides'], 'workspace overrides'),
      ],
      ['workspace catalog', dependencyCatalogs.catalog],
      ...Object.entries(catalogs).map(
        ([name, values]) =>
          [
            `workspace catalog ${name}`,
            record(values, `workspace catalog ${name}`),
          ] as const,
      ),
    ] as const;
    for (const [label, values] of policies)
      for (const [name, request] of Object.entries(values))
        assertReleaseCohortAliasRequest(producer, request, `${label} ${name}`);
  }
  const sourceCheckout = isCreatePackageSourceCheckout();
  const cohort = new Map(
    producer?.packages.map(pkg => [pkg.sourceName, pkg]) ?? [],
  );
  const members = [...apps, ...shared].map(
    app => `${app['path']}/package.json`,
  );
  members.push('package.json');
  const selectedRenderers = new Set(
    expected.apps
      .filter(app => app.emitsUi)
      .map(app => app.renderer)
      .filter(renderer => renderer !== undefined),
  );
  const uniformRenderer =
    selectedRenderers.size === 1 ? [...selectedRenderers][0] : undefined;
  // One native Core identity per workspace: the root records the authority.
  const native = readNativeArtifacts(rootManifest);
  for (const member of members) {
    const manifest = readJson(member);
    if (support !== undefined)
      assertSupportDependencyPolicies(manifest, support, member);
    const memberNative = readNativeArtifacts(manifest);
    assert(
      memberNative === undefined || sameJson(memberNative, native),
      `${member} native descriptor differs from the workspace native authority`,
    );
    if (uniformRenderer !== undefined) {
      if (member === 'package.json')
        assertWorkspaceRootToolingDependencies(
          manifest,
          uniformRenderer,
          dependencyCatalogs,
        );
      else
        assertRendererDependencies(
          manifest,
          uniformRenderer,
          undefined,
          dependencyCatalogs,
        );
    }
    for (const group of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ]) {
      for (const [name, request] of Object.entries(
        record(manifest[group] ?? {}, `${member} ${group}`),
      )) {
        if (producer !== undefined) {
          assertReleaseCohortAliasRequest(
            producer,
            request,
            `${member} ${name}`,
          );
          if (typeof request === 'string' && request.startsWith('catalog:')) {
            const catalogName = request.slice('catalog:'.length);
            const values = Boolean(catalogName)
              ? record(catalogs[catalogName] ?? {}, `catalog ${catalogName}`)
              : dependencyCatalogs.catalog;
            assertReleaseCohortAliasRequest(
              producer,
              values[name],
              `${member} ${name} catalog request`,
            );
          }
        }
        if (!(expected.modernPackages as string[]).includes(name)) continue;
        assert(
          typeof request === 'string',
          `${member} ${name} dependency request must be a string`,
        );
        const catalogRequest =
          request === 'catalog:ultramodern' ? catalog[name] : undefined;
        const effective = catalogRequest ?? request;
        assert(
          typeof effective === 'string' && effective.length > 0,
          `${member} ${name} has no catalog entry`,
        );
        if (request !== 'workspace:*')
          assert(
            request === 'catalog:ultramodern',
            `${member} ${name} must use the ultramodern catalog`,
          );
        assert(
          producer || sourceCheckout || request === 'workspace:*',
          `${member} ${name} uses the ultramodern catalog, but the installed ultramodern-create package is missing release-cohort.json. Install a published ultramodern-create release, or generate with --ultramodern-package-source workspace.`,
        );
        if (producer !== undefined && request !== 'workspace:*') {
          const release = cohort.get(name);
          assert(
            release,
            `${member} ${name} is absent from the installed release cohort`,
          );
          assert(
            effective === `npm:${release.targetName}@${release.version}`,
            `${member} ${name} catalog request disagrees with the installed release cohort`,
          );
        }
        let memberDir = path.dirname(path.join(root, member));
        let installedPath: string | undefined;
        while (memberDir.startsWith(path.resolve(root))) {
          const candidate = path.join(
            memberDir,
            'node_modules',
            name,
            'package.json',
          );
          if (fs.existsSync(candidate)) {
            installedPath = candidate;
            break;
          }
          if (memberDir === path.resolve(root)) break;
          memberDir = path.dirname(memberDir);
        }
        if (
          request !== 'workspace:*' &&
          fs.existsSync(path.join(root, 'node_modules'))
        ) {
          assert(installedPath, `${member} ${name} is not installed`);
        }
        if (
          installedPath !== undefined &&
          installedPath.length > 0 &&
          request !== 'workspace:*'
        ) {
          const installed = record(
            JSON.parse(fs.readFileSync(installedPath, 'utf8')),
            installedPath,
          );
          const aliasMatch = /^npm:(@[^/]+\/[^@]+)@(.+)$/u.exec(effective);
          assert(
            aliasMatch,
            `${member} ${name} catalog entry must name an installed package and version`,
          );
          assert(
            installed['name'] === aliasMatch[1] &&
              installed['version'] === aliasMatch[2],
            `${member} ${name} installed package identity/version disagrees with the catalog`,
          );
          if (producer !== undefined)
            assert(
              installed['version'] === producer.release.version,
              `${member} ${name} installed version disagrees with the release cohort`,
            );
        }
      }
    }
  }
  assertCompilerArchitecture(root, expected);
  console.log('UltraModern workspace validated');
}
