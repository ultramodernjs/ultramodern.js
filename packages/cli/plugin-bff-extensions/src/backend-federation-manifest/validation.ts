// @effect-diagnostics asyncFunction:off extendsNativeError:off globalTimers:off newPromise:off

import {
  formatBackendFederationValidationErrors,
  validateBackendFederationManifest as validateBackendFederationManifestContract,
} from '@modern-js/backend-federation-contracts';
import {
  BACKEND_FEDERATION_CONTRACT_VERSION,
  BACKEND_FEDERATION_NODE_ADAPTER_VERSION,
  type BackendFederatedEffectApiModule,
  type BackendFederationRemote,
} from '../backend-federation';
import {
  backendFederationCompatibility,
  formatBackendFederationIdentityIssues,
  validateBackendFederationCompatibility,
} from '../backend-federation/identity';
import {
  assertConsistentValue,
  assertManifestAdapter,
  assertVersionValue,
  BackendFederationManifestAdapterError,
} from './errors';
import {
  backendFederationMetadata,
  manifestDeliveryUnit,
  stringValue,
  versionBoundaryMetadata,
} from './metadata';
import type {
  BackendFederationManifest,
  BackendFederationVersionBoundaryExpectation,
} from './types';

function resolveExpectedBuildMarker(
  expected: BackendFederationVersionBoundaryExpectation,
) {
  if (
    expected.buildVersion !== undefined &&
    expected.buildMarker !== undefined &&
    expected.buildVersion !== expected.buildMarker
  ) {
    throw new BackendFederationManifestAdapterError(
      'version_mismatch',
      `[BFF][Effect] Backend federation expected buildVersion/buildMarker mismatch: buildVersion ${expected.buildVersion}, buildMarker ${expected.buildMarker}.`,
      undefined,
      {
        label: 'expected.buildVersion/buildMarker',
        expected: expected.buildVersion,
        received: expected.buildMarker,
      },
    );
  }

  return expected.buildMarker;
}

export function validateBackendFederationManifest(
  manifest: BackendFederationManifest,
  expected: BackendFederationVersionBoundaryExpectation = {},
) {
  const expectedBuildMarker = resolveExpectedBuildMarker(expected);
  const backendFederation = backendFederationMetadata(manifest);
  assertManifestAdapter(
    backendFederation,
    'manifest_invalid',
    '[BFF][Effect] Backend federation manifest must declare backendFederation metadata.',
  );
  const manifestShape = validateBackendFederationManifestContract(manifest, {
    expectedContractVersion: false,
    expectedNodeAdapterVersion: false,
  });
  assertManifestAdapter(
    manifestShape.ok,
    'manifest_invalid',
    `[BFF][Effect] Backend federation manifest schema invalid: ${formatBackendFederationValidationErrors(
      manifestShape.errors,
    )}.`,
  );

  assertManifestAdapter(
    backendFederation['runtimeFramework'] === 'effect',
    'strict_effect_required',
    '[BFF][Effect] Backend federation manifest must declare runtimeFramework: "effect".',
  );
  assertManifestAdapter(
    backendFederation['strictEffectApproach'] === true,
    'strict_effect_required',
    '[BFF][Effect] Backend federation manifest must declare strictEffectApproach: true.',
  );

  assertVersionValue(
    stringValue(backendFederation['contractVersion']),
    expected.contractVersion ?? BACKEND_FEDERATION_CONTRACT_VERSION,
    'manifest contractVersion',
  );
  assertVersionValue(
    stringValue(backendFederation['nodeAdapterVersion']),
    expected.nodeAdapterVersion ?? BACKEND_FEDERATION_NODE_ADAPTER_VERSION,
    'manifest nodeAdapterVersion',
  );

  const boundary = versionBoundaryMetadata(manifest);
  assertVersionValue(
    stringValue(backendFederation['name']) ??
      stringValue(manifest['name']) ??
      stringValue(manifest['id']),
    expected.remoteName,
    'manifest remoteName',
  );
  assertVersionValue(
    stringValue(boundary?.['packageName']),
    expected.packageName,
    'versionBoundary.packageName',
  );
  assertVersionValue(
    stringValue(boundary?.['version']),
    expected.version,
    'versionBoundary.version',
  );
  assertVersionValue(
    stringValue(boundary?.['buildVersion']),
    expected.buildVersion,
    'versionBoundary.buildVersion',
  );
  assertConsistentValue(
    stringValue(manifest['version']),
    stringValue(boundary?.['version']),
    'manifest versionBoundary.version',
  );
  assertConsistentValue(
    stringValue(manifest['buildVersion']),
    stringValue(boundary?.['buildVersion']),
    'manifest versionBoundary.buildVersion',
  );

  const deliveryUnit = manifestDeliveryUnit(backendFederation, boundary);
  assertConsistentValue(
    stringValue(deliveryUnit.boundary?.['buildMarker']),
    stringValue(boundary?.['buildVersion']),
    'versionBoundary.deliveryUnit.buildMarker vs versionBoundary.buildVersion',
  );
  assertConsistentValue(
    stringValue(deliveryUnit.top?.['unitId']),
    stringValue(deliveryUnit.boundary?.['unitId']),
    'backendFederation.deliveryUnit.unitId vs versionBoundary.deliveryUnit.unitId',
  );

  const manifestUnitId =
    stringValue(deliveryUnit.boundary?.['unitId']) ??
    stringValue(deliveryUnit.top?.['unitId']);
  assertManifestAdapter(
    manifestUnitId && stringValue(deliveryUnit.boundary?.['buildMarker']),
    'manifest_invalid',
    'Backend federation manifest requires delivery-unit unitId and buildMarker.',
  );
  assertVersionValue(manifestUnitId, expected.unitId, 'deliveryUnit.unitId');
  assertVersionValue(
    stringValue(deliveryUnit.boundary?.['buildMarker']),
    expectedBuildMarker,
    'deliveryUnit.buildMarker',
  );
}

export function validateLoadedBackendFederationContract(
  loaded: BackendFederatedEffectApiModule,
  manifest: BackendFederationManifest,
  remote: BackendFederationRemote,
) {
  const loadedContract = loaded.backendFederationContract;
  const backendFederation = backendFederationMetadata(manifest);
  const boundary = versionBoundaryMetadata(manifest);
  const compatibility = backendFederationCompatibility(loaded);

  assertManifestAdapter(
    compatibility,
    'version_mismatch',
    `[BFF][Effect] Backend federation expose ${remote.name}/${remote.expose?.replace(
      /^\.\//u,
      '',
    )} must declare compatibility metadata.`,
  );
  assertVersionValue(
    stringValue(loadedContract?.role),
    'microvertical-server',
    'expose role',
  );
  assertVersionValue(
    stringValue(loadedContract?.name),
    remote.name,
    'expose name',
  );

  const deliveryUnit = manifestDeliveryUnit(backendFederation, boundary);
  const manifestUnitId =
    stringValue(deliveryUnit.boundary?.['unitId']) ??
    stringValue(deliveryUnit.top?.['unitId']);
  const manifestBuildMarker = stringValue(
    deliveryUnit.boundary?.['buildMarker'],
  );

  const issues = validateBackendFederationCompatibility(compatibility, {
    contractVersion: stringValue(backendFederation?.['contractVersion']),
    nodeAdapterVersion: stringValue(backendFederation?.['nodeAdapterVersion']),
    packageName: stringValue(boundary?.['packageName']),
    unitId: manifestUnitId,
    build: manifestBuildMarker ?? stringValue(boundary?.['buildVersion']),
  });
  // Manifest validation establishes buildVersion/buildMarker consistency; the
  // executed expose is still checked independently against that trusted record.
  assertVersionValue(
    stringValue(compatibility['build']),
    stringValue(boundary?.['buildVersion']),
    'expose buildVersion',
  );
  assertManifestAdapter(
    issues.length === 0,
    'version_mismatch',
    `[BFF][Effect] ${formatBackendFederationIdentityIssues(issues)}.`,
  );
}

export function classifyLoadError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'timeout') ||
    /timed out/iu.test(message)
  ) {
    return 'timeout' as const;
  }

  if (message.includes('delivery-unit identity mismatch')) {
    return 'version_mismatch' as const;
  }

  if (
    message.includes('strictEffectApproach') ||
    message.includes('runtimeFramework')
  ) {
    return 'strict_effect_required' as const;
  }

  return 'remote_unavailable' as const;
}
