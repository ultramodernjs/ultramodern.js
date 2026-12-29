import {
  assertRendererProfileCompatibility,
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  type RendererProfile,
} from '@modern-js/backend-federation-contracts';
import { upath as path } from '@modern-js/utils';
import {
  buildArtifactPathFor,
  readBuildIdentity,
} from '../backend-federation-build/config';
import {
  resolveTopologyDeliveryUnit,
  resolveTopologyReleaseRole,
  resolveWorkerDeliveryUnitStamp,
} from '../cloudflare/delivery-unit';
import { pathPresent } from './framework-files';
import { type ReleaseEnvelope, SHELL_RELEASE_ENVELOPE_KIND } from './types';

/**
 * A fresh `deploy --skip-build` process must establish who owns the verified
 * bytes. Never mint a new build envelope from what happens to be in dist.
 */
export function assertDeploymentSource(
  envelope: ReleaseEnvelope | undefined,
  {
    apiOnly,
    appDirectory,
    distDirectory,
  }: { apiOnly: boolean; appDirectory: string; distDirectory: string },
  role?: 'microvertical' | 'shell',
  rendererProfile?: RendererProfile,
) {
  return resolveTopologyReleaseRole(appDirectory).then(declaredRole => {
    const source = buildArtifactPathFor(appDirectory);
    if (envelope === undefined) {
      // A standalone app doesn't participate. Removing dist's envelope and
      // identity file must not turn a participating app into a standalone one.
      const markers = [
        source,
        source.replace(/\.json$/u, '.ts'),
        path.join(distDirectory, BACKEND_FEDERATION_MANIFEST_FILE),
        path.join(distDirectory, BACKEND_FEDERATION_REMOTE_ENTRY_FILE),
      ];
      return Promise.all(markers.map(pathPresent)).then(present => {
        if (
          apiOnly ||
          role !== undefined ||
          declaredRole !== undefined ||
          present.some(Boolean)
        ) {
          throw new Error(
            '[ultramodern-release-envelope] Missing build evidence for this application. Rebuild before deploying.',
          );
        }
      });
    }
    const shell = envelope.kind === SHELL_RELEASE_ENVELOPE_KIND;
    if (
      (role !== undefined &&
        declaredRole !== undefined &&
        role !== declaredRole) ||
      shell !== ((declaredRole ?? role) === 'shell') ||
      Boolean(apiOnly) !== (envelope.ui === undefined)
    ) {
      throw new Error(
        '[ultramodern-release-envelope] Built role or UI surface does not match the application being deployed.',
      );
    }
    if (rendererProfile !== undefined && envelope.ui !== undefined) {
      assertRendererProfileCompatibility(
        rendererProfile,
        envelope.ui.rendererProfile,
      );
    }
    const topology =
      declaredRole === undefined
        ? Promise.resolve()
        : Promise.all([
            resolveTopologyDeliveryUnit(appDirectory),
            resolveWorkerDeliveryUnitStamp(appDirectory, distDirectory),
          ]).then(([expected, compiled]) => {
            if (
              expected === undefined ||
              compiled === undefined ||
              expected.unitId !== envelope.identity.unitId ||
              expected.buildMarker !== envelope.identity.buildMarker ||
              expected.sourceRevision !== envelope.identity.sourceRevision ||
              (!shell &&
                Boolean(expected.surfaces.api) !==
                  Boolean(envelope.surfaces.apiBackend.length))
            ) {
              throw new Error(
                '[ultramodern-release-envelope] Build identity or delivery surfaces no longer match the current workspace. Rebuild before deploying.',
              );
            }
          });
    return topology
      .then<boolean>(() => shell || pathPresent(source))
      .then(required => {
        if (!required) return;
        return readBuildIdentity(appDirectory).then(identity => {
          if (
            identity.unitId !== envelope.identity.unitId ||
            identity.version !== envelope.identity.releaseVersion
          ) {
            throw new Error(
              '[ultramodern-release-envelope] Build does not belong to this delivery unit and version.',
            );
          }
        });
      });
  });
}
