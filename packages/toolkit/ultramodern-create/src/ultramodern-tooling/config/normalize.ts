import fs from 'node:fs';
import path from 'node:path';
import { verticalsFromTopology } from '../../ultramodern-workspace/add-vertical/topology';
import {
  createNeutralOwnership,
  shellApp,
} from '../../ultramodern-workspace/descriptors';
import { readModuleFederationExposePaths } from '../../ultramodern-workspace/mf-validation';
import { toEnvSegment } from '../../ultramodern-workspace/naming';
import { getRendererGenerationProfile } from '../../ultramodern-workspace/renderer-profile';
import type { WorkspaceApp } from '../../ultramodern-workspace/types';
import { readJsonObject } from './json';
import { packageScopeFromRoot, readWorkspacePackageSource } from './metadata';
import type {
  UltramodernToolingConfig,
  UltramodernToolingConfigApp,
} from './types';

export type UltramodernWorkspaceInputs = {
  topology: Record<string, any>;
  overlay: Record<string, any>;
};

/** Resolve declarative application membership without executing application code. */
export function normalizeWorkspaceInputs(
  workspaceRoot: string,
  inputs: UltramodernWorkspaceInputs,
) {
  const { topology, overlay } = inputs;
  const { schemaVersion, shell, verticals, shells, sharedPackages } = topology;
  const { schemaVersion: overlayVersion, ports: developmentPorts } = overlay;
  const hasShell = Boolean(shell);
  if (
    schemaVersion !== 1 ||
    !hasShell ||
    !Array.isArray(verticals) ||
    (shells !== undefined && !Array.isArray(shells))
  ) {
    throw new Error(
      'Invalid topology/reference-topology.json: expected schemaVersion 1, shell, verticals and optional shells.',
    );
  }
  if (
    overlayVersion !== 1 ||
    developmentPorts === null ||
    typeof developmentPorts !== 'object'
  ) {
    throw new Error(
      'Invalid development overlay: expected schemaVersion 1 and ports.',
    );
  }
  const records = [shell, ...verticals, ...(shells ?? [])];
  const ids = new Set<string>();
  const paths = new Set<string>();
  const ports = new Map<number, string>();
  const root = fs.realpathSync(workspaceRoot);
  const manifests = new Map<
    string,
    { name: string; manifest: ReturnType<typeof readJsonObject> }
  >();
  const apps: WorkspaceApp[] = records.map((entry, index) => {
    if (typeof entry.id !== 'string' || entry.id === '' || ids.has(entry.id))
      throw new Error(`Missing or duplicate topology app id: ${entry.id}.`);
    ids.add(entry.id);
    if (
      typeof entry.path !== 'string' ||
      entry.path === '' ||
      path.isAbsolute(entry.path)
    )
      throw new Error(`Topology ${entry.id} requires a relative path.`);
    const appPath = path.resolve(root, entry.path);
    const lexicalRelative = path.relative(root, appPath);
    if (
      lexicalRelative === '' ||
      lexicalRelative === '..' ||
      lexicalRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(lexicalRelative)
    )
      throw new Error(
        `Topology ${entry.id} has an unsafe or duplicate path: ${entry.path}.`,
      );
    const appRoot = fs.realpathSync(appPath);
    const relative = path.relative(root, appRoot);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      paths.has(appRoot)
    ) {
      throw new Error(
        `Topology ${entry.id} has an unsafe or duplicate path: ${entry.path}.`,
      );
    }
    paths.add(appRoot);
    const manifestPath = path.join(appRoot, 'package.json');
    const manifest = readJsonObject(manifestPath);
    const { name } = manifest;
    if (
      typeof name !== 'string' ||
      name === '' ||
      (entry.package !== undefined && name !== entry.package)
    ) {
      throw new Error(
        `Topology ${entry.id} package identity disagrees with ${entry.path}/package.json.`,
      );
    }
    manifests.set(entry.id, { manifest, name });
    const port = developmentPorts[entry.id];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port))
      throw new Error(
        `Invalid or duplicate development port for ${entry.id}: ${port}.`,
      );
    ports.set(port, entry.id);
    const isShell = index === 0 || index > verticals.length;
    if (entry.kind !== (isShell ? 'shell' : 'vertical'))
      throw new Error(`Invalid topology app kind for ${entry.id}.`);
    const packageSuffix = name.slice(name.lastIndexOf('/') + 1);
    if (isShell) {
      const hasDeliveryUnit = Boolean(entry.deliveryUnit);
      return {
        ...shellApp,
        ...(entry.surfaceProfile !== undefined
          ? { surfaceProfile: entry.surfaceProfile }
          : {}),
        id: entry.id,
        directory: entry.path,
        packageSuffix,
        displayName: entry.displayName ?? entry.id,
        port,
        portEnv:
          entry.portEnv ??
          (entry.id === shellApp.id
            ? shellApp.portEnv
            : `SHELL_${toEnvSegment(entry.id.replace(/^shell-/u, ''))}_PORT`),
        mfName: entry.moduleFederation?.name ?? entry.id,
        verticalRefs:
          entry.verticalRefs ?? entry.moduleFederation?.verticalRefs ?? [],
        ...(hasDeliveryUnit ? { deliveryUnit: entry.deliveryUnit } : {}),
        renderer: entry.renderer,
        rendererIdentity: entry.rendererIdentity,
        rendererIdentities: entry.rendererIdentities,
        rendererProfile: entry.rendererProfile,
        routerBindings: entry.routerBindings,
        rendererCapabilities: entry.rendererCapabilities,
        ownership:
          entry.ownership ?? createNeutralOwnership(entry.id, 'tier-0-shell'),
      };
    }
    const [app] = verticalsFromTopology(
      { verticals: [entry] },
      developmentPorts,
    );
    if (app === undefined)
      throw new Error(`Missing topology vertical: ${entry.id}.`);
    const actualExposes = readModuleFederationExposePaths(
      workspaceRoot,
      entry.path,
    );
    return {
      ...app,
      packageSuffix,
      ...(actualExposes !== undefined ? { exposes: actualExposes } : {}),
    };
  });
  const knownPackages = new Set([
    ...[...manifests.values()].map(({ name }) => name),
    ...(sharedPackages ?? []).map(
      ({ package: packageName }: Record<string, unknown>) => packageName,
    ),
  ]);
  const primaryShell = apps[0];
  if (primaryShell === undefined) throw new Error('Missing topology shell.');
  function manifestFor(id: string) {
    const record = manifests.get(id);
    if (record === undefined)
      throw new Error(`Missing package manifest for topology app: ${id}.`);
    return record;
  }
  const { dependencies, devDependencies } = manifestFor(
    primaryShell.id,
  ).manifest;
  const inheritedWorkspaceDependencies = Object.fromEntries(
    Object.entries(dependencies ?? {}).filter(
      (entry): entry is [string, string] => {
        const [name, value] = entry;
        return (
          typeof value === 'string' &&
          value.startsWith('workspace:') &&
          !name.startsWith('@modern-js/') &&
          !knownPackages.has(name)
        );
      },
    ),
  );
  const config: UltramodernToolingConfig = {
    workspace: {
      packageScope: packageScopeFromRoot(workspaceRoot),
    },
    packageSource: readWorkspacePackageSource(workspaceRoot),
    features: {
      tailwind: Boolean(
        devDependencies?.tailwindcss ?? dependencies?.tailwindcss,
      ),
    },
    inheritedWorkspaceDependencies,
    topology: {
      apps: apps.map(app => ({
        id: app.id,
        kind: app.kind,
        path: app.directory,
        package: manifestFor(app.id).name,
        packageSuffix: app.packageSuffix,
        displayName: app.displayName,
        ...(app.domain !== undefined ? { domain: app.domain } : {}),
        port: app.port,
        portEnv: app.portEnv,
        ...surfaceMetadata(app),
        ...(app.surfaceProfile === 'api-only' ||
        // Membership is read before authoritative app configs can refresh the
        // persisted renderer tuple. Select capabilities without validating that
        // derived snapshot; resolved workspace validation still checks it.
        (app.renderer !== undefined &&
          (app.renderer === 'none' ||
            !getRendererGenerationProfile(app.renderer).capabilities
              .federation))
          ? {}
          : {
              moduleFederation: {
                role: app.kind === 'shell' ? 'host' : 'remote',
                name: app.mfName,
                exposes: Object.keys(app.exposes ?? {}),
                ...(app.exposes !== undefined
                  ? { exposePaths: app.exposes }
                  : {}),
                ...(app.verticalRefs !== undefined
                  ? { verticalRefs: app.verticalRefs }
                  : {}),
              },
            }),
        ...(app.api !== undefined ? { api: app.api } : {}),
      })),
    },
  };
  return {
    raw: inputs,
    config,
    apps,
    primaryShell,
    verticals: apps.filter(app => app.kind === 'vertical'),
    additionalShells: apps.filter(
      (app, index) => index > 0 && app.kind === 'shell',
    ),
  };
}

function surfaceMetadata(app: WorkspaceApp | UltramodernToolingConfigApp) {
  return {
    ...(app.surfaceProfile !== undefined
      ? { surfaceProfile: app.surfaceProfile }
      : {}),
    ...(app.deliveryUnitKind !== undefined
      ? { deliveryUnitKind: app.deliveryUnitKind }
      : {}),
    ...(app.deliveryUnit !== undefined
      ? { deliveryUnit: app.deliveryUnit }
      : {}),
    ...(app.renderer !== undefined ? { renderer: app.renderer } : {}),
    ...(app.rendererIdentity !== undefined
      ? { rendererIdentity: app.rendererIdentity }
      : {}),
    ...(app.rendererIdentities !== undefined
      ? { rendererIdentities: app.rendererIdentities }
      : {}),
    ...(app.rendererProfile !== undefined
      ? { rendererProfile: app.rendererProfile }
      : {}),
    ...(app.routerBindings !== undefined
      ? { routerBindings: app.routerBindings }
      : {}),
    ...(app.rendererCapabilities !== undefined
      ? { rendererCapabilities: app.rendererCapabilities }
      : {}),
  };
}

export function workspaceAppsFromToolingConfig(
  config: UltramodernToolingConfig,
  _workspaceRoot?: string,
): WorkspaceApp[] {
  return config.topology.apps.map(app => ({
    id: app.id,
    kind: app.kind,
    directory: app.path,
    packageSuffix: app.packageSuffix ?? app.id,
    displayName: app.displayName ?? app.id,
    port: app.port!,
    portEnv: app.portEnv!,
    mfName: app.moduleFederation?.name ?? app.id,
    ...(app.domain !== undefined ? { domain: app.domain } : {}),
    ...surfaceMetadata(app),
    ...(app.moduleFederation?.exposePaths !== undefined
      ? { exposes: app.moduleFederation?.exposePaths }
      : {}),
    ...(app.moduleFederation?.verticalRefs !== undefined
      ? { verticalRefs: app.moduleFederation?.verticalRefs }
      : {}),
    ...(app.api !== undefined ? { api: app.api } : {}),
    ownership: createNeutralOwnership(app.id),
  }));
}

export function allWorkspaceAppsFromToolingConfig(
  config: UltramodernToolingConfig,
  workspaceRoot?: string,
) {
  return workspaceAppsFromToolingConfig(config, workspaceRoot);
}

/** Refresh only exact former generated URLs; authored overlay choices survive. */
export function reconcileGeneratedOverlayUrls(
  existing: Record<string, any>,
  previous: Record<string, any>,
  projected: Record<string, any>,
) {
  return Object.fromEntries(
    ['manifests', 'apis'].map(key => {
      const authored = { ...existing[key] };
      for (const [id, value] of Object.entries(authored)) {
        if (value === previous[key]?.[id]) delete authored[id];
      }
      return [key, { ...projected[key], ...authored }];
    }),
  );
}

// Projection keys remain framework-owned; fields outside that projection are
// carried through at every nesting level, including app/remote records by id.
export function preserveUnknownProjectionFields(
  current: any,
  projected: any,
): any {
  if (Array.isArray(projected)) {
    return projected.map(entry => {
      const previous =
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.id === 'string' &&
        Array.isArray(current)
          ? current.find(candidate => candidate?.id === entry.id)
          : undefined;
      return preserveUnknownProjectionFields(previous, entry);
    });
  }
  if (projected === null || typeof projected !== 'object') return projected;
  const previous =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? current
      : {};
  return {
    ...previous,
    ...Object.fromEntries(
      Object.entries(projected).map(([key, value]) => [
        key,
        preserveUnknownProjectionFields(previous[key], value),
      ]),
    ),
  };
}
