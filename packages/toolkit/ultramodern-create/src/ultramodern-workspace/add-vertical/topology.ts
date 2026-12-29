import { apiTopologyMetadata } from '../api';
import { createBackendFederationContract } from '../backend-federation';
import {
  createDeliveryUnitRecord,
  deliveryUnitContractBlock,
} from '../delivery-unit';
import {
  createModuleFederationRemoteContracts,
  createNeutralOwnership,
  shellApp,
} from '../descriptors';
import { packageName, toEnvSegment, toPascalCase } from '../naming';
import { createCloudflareDeployContract } from '../policy';
import {
  type RendererMetadataPhase,
  rendererMetadataProjection,
} from '../renderer-identity';
import {
  appSupportsFederation,
  resolveAppGenerationProfile,
} from '../renderer-profile';
import type {
  JsonValue,
  Ownership,
  WorkspaceApi,
  WorkspaceApp,
} from '../types';
import {
  isVerticalApiProtocol,
  isVerticalPreset,
  isWorkspaceDeliveryUnitKind,
} from '../types';

export function verticalTopologyEntry(
  scope: string,
  vertical: WorkspaceApp,
  remotes: WorkspaceApp[] = [],
  phase: RendererMetadataPhase = 'resolved',
): JsonValue {
  const backendFederation = createBackendFederationContract(scope, vertical);
  const deliveryUnit = createDeliveryUnitRecord(scope, vertical);

  const { rendererCapabilities, ...metadata } = rendererMetadataProjection(
    { ...vertical, deliveryUnit },
    phase,
  );
  const api = apiTopologyMetadata(vertical);

  return {
    id: vertical.id,
    kind: vertical.kind,
    ...metadata,
    ...(rendererCapabilities === undefined ? {} : { rendererCapabilities }),
    // Additive v1 extensions are emitted only when present on the descriptor.
    // This keeps default output byte-identical while allowing an
    // extended-v1 value to survive a read/mutate/re-emit cycle.
    ...(Boolean(vertical.surfaceProfile)
      ? { surfaceProfile: vertical.surfaceProfile }
      : {}),
    ...(Boolean(vertical.deliveryUnitKind)
      ? { deliveryUnitKind: vertical.deliveryUnitKind }
      : {}),
    ...(Boolean(vertical.domain) ? { domain: vertical.domain } : {}),
    package: packageName(scope, vertical.packageSuffix),
    path: vertical.directory,
    ...(appSupportsFederation(vertical)
      ? {
          moduleFederation: {
            role: 'remote',
            name: vertical.mfName,
            manifestUrl: `http://localhost:${vertical.port}/mf-manifest.json`,
            exposes: Object.keys(vertical.exposes ?? {}),
            ...((vertical.verticalRefs?.length ?? 0) > 0
              ? {
                  verticalRefs: vertical.verticalRefs,
                  remotes: createModuleFederationRemoteContracts(
                    vertical,
                    remotes,
                  ),
                }
              : {}),
            ssr: true,
            sharedContractVersion: 'mf-ssr-contract-v1',
          },
        }
      : {}),
    ...(backendFederation !== undefined ? { backendFederation } : {}),
    deliveryUnit: deliveryUnitContractBlock(deliveryUnit),
    ...(api === undefined ? {} : { api }),
    ...(vertical.renderer === 'none' ||
    resolveAppGenerationProfile(vertical)?.capabilities.workers === true
      ? { cloudflare: createCloudflareDeployContract(scope, vertical) }
      : {}),
    ownership: vertical.ownership,
  };
}

export function ownershipEntry(
  scope: string,
  owner: {
    id: string;
    packageSuffix: string;
    directory: string;
    ownership: Ownership;
  },
): JsonValue {
  return {
    id: owner.id,
    package: packageName(scope, owner.packageSuffix),
    path: owner.directory,
    ownership: owner.ownership,
  };
}

export function verticalsFromTopology(
  topology: Record<string, any>,
  ports: Record<string, unknown>,
) {
  return (topology['verticals'] ?? []).map((vertical: any) => {
    const domain = vertical.domain ?? String(vertical.id);
    const packageSuffix = vertical.package?.split('/').at(-1) ?? domain;
    const apiTopology = vertical.api;
    const apiProtocol = isVerticalApiProtocol(apiTopology?.protocol)
      ? apiTopology.protocol
      : undefined;
    const surfaceProfile = isVerticalPreset(vertical.surfaceProfile)
      ? vertical.surfaceProfile
      : undefined;
    const deliveryUnitKind = isWorkspaceDeliveryUnitKind(
      vertical.deliveryUnitKind,
    )
      ? vertical.deliveryUnitKind
      : undefined;
    const api =
      apiTopology?.runtime === 'effect'
        ? ({
            stem:
              typeof apiTopology.stem === 'string'
                ? apiTopology.stem
                : typeof apiTopology.basePath === 'string'
                  ? (apiTopology.basePath.split('/').filter(Boolean).at(-1) ??
                    domain)
                  : domain,
            prefix: apiTopology.bff?.prefix ?? `/${domain}-api`,
            consumedBy: Array.isArray(apiTopology.consumedBy)
              ? apiTopology.consumedBy
              : [shellApp.id, vertical.id],
            ...(apiProtocol === undefined ? {} : { protocol: apiProtocol }),
          } satisfies WorkspaceApi)
        : undefined;

    return {
      id: vertical.id,
      directory:
        typeof vertical.path === 'string'
          ? vertical.path
          : `verticals/${domain}`,
      packageSuffix,
      displayName: vertical.displayName ?? `${toPascalCase(domain)} Vertical`,
      kind: 'vertical',
      domain,
      portEnv: `VERTICAL_${toEnvSegment(domain)}_PORT`,
      port: typeof ports[vertical.id] === 'number' ? ports[vertical.id] : 0,
      mfName:
        vertical.moduleFederation?.name ?? `vertical${toPascalCase(domain)}`,
      ...(Boolean(vertical.deliveryUnit)
        ? { deliveryUnit: vertical.deliveryUnit }
        : {}),
      ...(vertical.renderer === undefined
        ? {}
        : { renderer: vertical.renderer }),
      ...(Boolean(vertical.rendererIdentity)
        ? { rendererIdentity: vertical.rendererIdentity }
        : {}),
      ...(Boolean(vertical.rendererIdentities)
        ? { rendererIdentities: vertical.rendererIdentities }
        : {}),
      ...(Boolean(vertical.rendererProfile)
        ? { rendererProfile: vertical.rendererProfile }
        : {}),
      ...(vertical.routerBindings !== undefined
        ? { routerBindings: vertical.routerBindings }
        : {}),
      ...(Boolean(vertical.rendererCapabilities)
        ? { rendererCapabilities: vertical.rendererCapabilities }
        : {}),
      ...(surfaceProfile === undefined ? {} : { surfaceProfile }),
      ...(deliveryUnitKind === undefined ? {} : { deliveryUnitKind }),
      ...(Array.isArray(vertical.moduleFederation?.exposes)
        ? {
            exposes: Object.fromEntries(
              vertical.moduleFederation.exposes.map((expose: string) => [
                expose,
                vertical.moduleFederation?.exposePaths?.[expose] ??
                  (expose === './Route'
                    ? './src/federation-entry.tsx'
                    : expose === './Widget'
                      ? `./src/components/${domain}-widget.tsx`
                      : ''),
              ]),
            ),
          }
        : {}),
      ...(Array.isArray(vertical.moduleFederation?.verticalRefs)
        ? { verticalRefs: vertical.moduleFederation.verticalRefs }
        : Array.isArray(vertical.moduleFederation?.remotes)
          ? {
              verticalRefs: vertical.moduleFederation.remotes
                .map((entry: any) => entry.id)
                .filter((id: unknown): id is string => typeof id === 'string'),
            }
          : {}),
      ...(api !== undefined ? { api } : {}),
      ownership: vertical.ownership ?? createNeutralOwnership(vertical.id),
    };
  }) as WorkspaceApp[];
}
