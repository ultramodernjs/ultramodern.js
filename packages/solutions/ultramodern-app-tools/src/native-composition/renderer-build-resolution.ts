import { resolveTopologyDeliveryUnit } from '@modern-js/app-tools-extensions/cloudflare/delivery-unit';
import { resolveRendererBuildIdentities } from '@modern-js/app-tools-extensions/renderer-build-identity';
import type { Renderer } from '@modern-js/renderer-core';
import type { NativeInfrastructureOptions } from './native-infrastructure';
import {
  resolveRendererProfileMetadata,
  resolveRendererRouterFrameworks,
} from './renderer-profile';
import { resolveEntrypointRouterBindings } from './renderer-router-resolution';

/** Resolve the renderer identities of one build from its config and installs. */
export function createRendererBuildIdentityResolver(
  renderer: Renderer,
): NonNullable<NativeInfrastructureOptions['resolveBuildIdentities']> {
  return async context => {
    const metadata = resolveRendererProfileMetadata(renderer);
    const routerBindings = await resolveEntrypointRouterBindings(
      renderer,
      context.entrypoints,
      context.pluginNames ?? [],
      metadata,
      context.appDirectory,
    );
    const delivery = await resolveTopologyDeliveryUnit(context.appDirectory);
    if (delivery !== undefined && delivery.surfaces.ui === undefined)
      throw new Error(
        'A renderer UI build requires the authoritative UI delivery surface app identity',
      );
    return resolveRendererBuildIdentities({
      projectRoot: context.appDirectory,
      renderer,
      profile: metadata.profile,
      routerBindings,
      routerFrameworks: resolveRendererRouterFrameworks(renderer),
      entryNames: context.entrypoints.map(entrypoint => entrypoint.entryName),
      mode:
        context.mode ??
        (process.env['NODE_ENV'] === 'production'
          ? 'production'
          : 'development'),
      ...(delivery !== undefined
        ? {
            appId: delivery.appId,
            // Already resolved by `resolveUltramodernReleaseIdentity`.
            deliveryUnit: {
              unitId: delivery.unitId,
              buildMarker: delivery.buildMarker,
              sourceRevision: delivery.sourceRevision,
            },
          }
        : context.packageName !== undefined && context.packageName.length > 0
          ? { appId: context.packageName }
          : {}),
    });
  };
}
