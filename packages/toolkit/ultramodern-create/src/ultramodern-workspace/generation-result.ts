import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rpcPath } from './api/rpc';
import { createDeliveryUnitRecord } from './delivery-unit';
import { apiSurface, exposeSurface } from './delivery-unit-schema/surfaces';
import type {
  DeliveryUnitDescriptor,
  SurfaceDescriptor,
} from './delivery-unit-schema/types';
import { appHasApi, resolveApiProtocol } from './descriptors';
import { normalizePath, packageName } from './naming';
import {
  type RendererMetadataPhase,
  rendererMetadataProjection,
} from './renderer-identity';
import {
  appSupportsFederation,
  resolveAppGenerationProfile,
  resolveWorkspaceRenderer,
} from './renderer-profile';
import type {
  ResolvedPackageSource,
  UltramodernGeneratedAppDescriptor,
  UltramodernGenerationOperation,
  UltramodernGenerationResult,
  UltramodernGenerationWarning,
  WorkspaceApp,
} from './types';
import { resolveOwnerAttribution } from './types';
import { EFFECT_VERSION, TAILWIND_VERSION } from './versions';

/** Opaque, stable id for the current platform baseline cohort (G1d). */
const BASELINE_COHORT_ID = 'ultramodern-platform-baseline-v2';

export const ignoredSnapshotDirectories = new Set([
  '.git',
  '.nx',
  '.output',
  'coverage',
  'dist',
  'node_modules',
]);

type FileSnapshot = Map<string, string>;

export function createFileSnapshot(root: string): FileSnapshot {
  const files: FileSnapshot = new Map();

  if (!fs.existsSync(root)) {
    return files;
  }

  function collect(currentDir: string) {
    for (const entry of fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isDirectory() && ignoredSnapshotDirectories.has(entry.name)) {
        continue;
      }

      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        collect(entryPath);
      } else if (entry.isFile()) {
        const relativePath = normalizePath(path.relative(root, entryPath));
        files.set(relativePath, hashFile(entryPath));
      }
    }
  }

  collect(root);
  return files;
}

export function diffFileSnapshots(
  before: FileSnapshot,
  after: FileSnapshot,
): Pick<UltramodernGenerationResult, 'createdPaths' | 'rewrittenPaths'> {
  const createdPaths: string[] = [];
  const rewrittenPaths: string[] = [];

  for (const [relativePath, hash] of after) {
    const previousHash = before.get(relativePath);
    if (previousHash === undefined) {
      createdPaths.push(relativePath);
    } else if (previousHash !== hash) {
      rewrittenPaths.push(relativePath);
    }
  }

  return {
    createdPaths: createdPaths.sort(),
    rewrittenPaths: rewrittenPaths.sort(),
  };
}

/** CodeSmith overlays of an add command may only write inside the new app. */
export function assertOverlayKeptExistingSource(
  beforeOverlays: FileSnapshot,
  afterOverlays: FileSnapshot,
  createdAppDirectory: string,
): void {
  const appPrefix = `${normalizePath(createdAppDirectory).replace(/\/+$/u, '')}/`;
  const changed = [
    ...new Set([...beforeOverlays.keys(), ...afterOverlays.keys()]),
  ]
    .filter(
      relativePath =>
        !relativePath.startsWith(appPrefix) &&
        beforeOverlays.get(relativePath) !== afterOverlays.get(relativePath),
    )
    .sort();
  if (Boolean(changed.length)) {
    throw new Error(
      `CodeSmith overlay changed existing authored source: ${changed[0]}. Edit original source before add; overlays may only write inside the new application.`,
    );
  }
}

export function createGenerationResult(options: {
  operation: UltramodernGenerationOperation;
  workspaceRoot: string;
  packageScope: string;
  packageSource: ResolvedPackageSource;
  createdApps: WorkspaceApp[];
  createdPaths: string[];
  rewrittenPaths: string[];
  warnings?: UltramodernGenerationWarning[];
  phase?: RendererMetadataPhase;
}): UltramodernGenerationResult {
  const createdApps = options.createdApps.map(app =>
    createGeneratedAppDescriptor(options.packageScope, app, options.phase),
  );

  return {
    operation: options.operation,
    workspaceRoot: options.workspaceRoot,
    packageScope: options.packageScope,
    packageSource: { ...options.packageSource },
    createdApps,
    createdPaths: [...options.createdPaths].sort(),
    rewrittenPaths: [...options.rewrittenPaths].sort(),
    assignedPorts: Object.fromEntries(
      createdApps.map(app => [app.id, app.port]),
    ),
    moduleFederationNames: Object.fromEntries(
      createdApps
        .filter(app => app.moduleFederationName)
        .map(app => [app.id, app.moduleFederationName!]),
    ),
    apiPrefixes: Object.fromEntries(
      createdApps
        .filter(app => app.apiPrefix)
        .map(app => [app.id, app.apiPrefix as string]),
    ),
    generatedContractPath: 'topology/reference-topology.json',
    warnings: options.warnings ?? [],
    deliveryUnits: options.createdApps.map(app =>
      createGeneratedDeliveryUnitDescriptor(options.packageScope, app),
    ),
  };
}

/**
 * Build the canonical {@link DeliveryUnitDescriptor} for a generated app (G1d).
 * Identity (`unitId` / `buildMarker` / `sourceRevision`) is taken straight from
 * {@link createDeliveryUnitRecord} — the same function the emitted delivery-unit
 * records use in the same process — so the exposed descriptor matches the
 * records on disk. Every app kind (shell, UI-only vertical, api vertical)
 * carries a descriptor with the same release identity.
 */
function createGeneratedDeliveryUnitDescriptor(
  scope: string,
  app: WorkspaceApp,
): DeliveryUnitDescriptor {
  const record = createDeliveryUnitRecord(scope, app);
  // Expose keys (e.g. `./Cart`) are MF module specifiers, not grammar-valid
  // SurfaceRef segments. The shared mapper sanitizes and classifies each expose.
  const surfaces: SurfaceDescriptor[] = Object.entries(app.exposes ?? {}).map(
    ([key, value]) => exposeSurface(app, key, value),
  );
  if (appHasApi(app)) {
    surfaces.push(
      apiSurface(
        app.api,
        resolveApiProtocol(app),
        resolveApiProtocol(app) === 'rpc' ? rpcPath(app) : app.api.prefix,
      ),
    );
  }

  const canonicalKind: DeliveryUnitDescriptor['kind'] =
    app.kind === 'shell' ? 'shell' : (app.deliveryUnitKind ?? 'microvertical');
  const generation = resolveAppGenerationProfile(app);

  return {
    unitId: record.unitId,
    kind: canonicalKind,
    owner: resolveOwnerAttribution(app.ownership),
    sourceRevision: record.sourceRevision,
    buildMarker: record.buildMarker,
    baselineCohort: {
      cohortId: BASELINE_COHORT_ID,
      resolved: {
        renderer: resolveWorkspaceRenderer(app),
        ...(generation !== undefined
          ? {
              rendererVersion: generation.profile.hydration.version,
              compiler: generation.profile.compiler,
              router: generation.profile.router,
              protocolVersion: generation.profile.protocolVersion,
            }
          : {}),
        effect: EFFECT_VERSION,
        tailwind: TAILWIND_VERSION,
      },
    },
    surfaces,
  };
}

function createGeneratedAppDescriptor(
  scope: string,
  app: WorkspaceApp,
  phase: RendererMetadataPhase = 'resolved',
): UltramodernGeneratedAppDescriptor {
  return {
    id: app.id,
    directory: app.directory,
    packageName: packageName(scope, app.packageSuffix),
    packageSuffix: app.packageSuffix,
    displayName: app.displayName,
    kind: app.kind,
    portEnv: app.portEnv,
    port: app.port,
    ...rendererMetadataProjection(app, phase),
    ...(appSupportsFederation(app)
      ? {
          moduleFederationName: app.mfName,
          ...(app.exposes !== undefined ? { exposes: { ...app.exposes } } : {}),
        }
      : {}),
    ...(appHasApi(app) ? { apiPrefix: app.api.prefix } : {}),
  };
}

function hashFile(filePath: string): string {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}
