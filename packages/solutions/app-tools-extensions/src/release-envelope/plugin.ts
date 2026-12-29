import type { RendererProfile } from '@modern-js/backend-federation-contracts';
import { resolveCloudflareMode } from '../cloudflare/mode';
import type {
  CloudflareWorkerDeployConfig,
  NodePublicAssetConfig,
} from '../config';
import {
  NODE_PUBLIC_ASSET_SCOPE,
  normalizeDeclaredPublicAssets,
  resolveAddedDeclaredPublicAssetPaths,
} from '../deploy-output/public-assets';
import {
  type DeployOutputContext,
  getDeployingTarget,
  getDeployStagingDirectory,
  type ResolvedDeployTarget,
} from '../deploy-output/target';
import { assertDeploymentSource } from './deployment-source';
import {
  emitFrameworkMicroVerticalReleaseEnvelope,
  emitNodeStagedReleaseEnvelope,
  verifyBuildOutputReleaseEnvelope,
  verifyNodeReleaseEnvelopeStaging,
} from './framework-output';

export interface ReleaseEnvelopeConfig {
  deploy?: {
    releaseEnvelopeRole?: 'microvertical' | 'shell';
    node?: { publicAssets?: NodePublicAssetConfig[] };
    worker?: Pick<CloudflareWorkerDeployConfig, 'mode' | 'ssr'>;
  };
}

export interface ReleaseEnvelopeAppContext extends DeployOutputContext {
  apiOnly: boolean;
  appDirectory: string;
  distDirectory: string;
  metaName: string;
  deployTarget?: ResolvedDeployTarget;
  builder?: {
    onAfterBuild(hook: { order: 'post'; handler: () => Promise<void> }): void;
  } | null;
}

export interface ReleaseEnvelopePluginApi<
  Config extends ReleaseEnvelopeConfig = ReleaseEnvelopeConfig,
> {
  getAppContext(): ReleaseEnvelopeAppContext;
  getNormalizedConfig(): Config;
  onBeforeBuild(handler: () => Promise<void>): void;
  onAfterBuild(handler: () => Promise<void>): void;
  onBeforeDeploy(handler: () => Promise<void>): void;
  onAfterDeploy(handler: () => Promise<void>): void;
}

export interface ReleaseEnvelopePlugin<
  Config extends ReleaseEnvelopeConfig = ReleaseEnvelopeConfig,
> {
  name: string;
  pre: string[];
  post?: string[];
  setup(api: ReleaseEnvelopePluginApi<Config>): void;
}

/** Hash the finished build. App-tools writes the resolved configuration and
 * environment files after every plugin's after-build hook, so the seal joins
 * the compiler's own last hook group. Registering it once the build starts also
 * keeps it out of parallel compile workers, which only see part of the output. */
const sealFinishedBuild = <Config extends ReleaseEnvelopeConfig>(
  api: ReleaseEnvelopePluginApi<Config>,
  resolveRendererProfile?: (config: Config) => RendererProfile,
) => {
  const seal = (): Promise<void> => {
    const { apiOnly, appDirectory, distDirectory, deployTarget } =
      api.getAppContext();
    const target = deployTarget?.target;
    if (target !== 'node' && target !== 'cloudflare') return Promise.resolve();
    const config = api.getNormalizedConfig();
    const role = config.deploy?.releaseEnvelopeRole;
    return emitFrameworkMicroVerticalReleaseEnvelope({
      apiOnly,
      appDirectory,
      distDirectory,
      ...(role !== undefined ? { role } : {}),
      // A local compile may have a workspace identity but cannot be promoted.
      requirePromotable: false,
      target,
      mode:
        target === 'node'
          ? 'node'
          : resolveCloudflareMode(config.deploy?.worker),
      ...(!apiOnly && resolveRendererProfile !== undefined
        ? {
            expectedRendererProfile: resolveRendererProfile(config),
          }
        : {}),
    }).then(() => undefined);
  };
  const { apiOnly, builder } = api.getAppContext();
  if (apiOnly) {
    api.onAfterBuild(seal);
    return;
  }
  if (builder === undefined || builder === null)
    throw new Error(
      '[ultramodern-release-envelope] A UI build requires its compiler before it can be sealed.',
    );
  builder.onAfterBuild({ order: 'post', handler: seal });
};

export const createUltramodernReleaseEnvelopePlugin = <
  Config extends ReleaseEnvelopeConfig,
>({
  resolveRendererProfile,
}: {
  resolveRendererProfile?: (config: Config) => RendererProfile;
} = {}): ReleaseEnvelopePlugin<Config> => ({
  name: '@modern-js/ultramodern-release-envelope',
  pre: [
    '@modern-js/backend-federation-build',
    '@modern-js/plugin-bff',
    '@modern-js/plugin-ssg',
    '@modern-js/deploy-output-aliases',
    '@modern-js/deploy-output-public-assets',
  ],
  post: ['@modern-js/plugin-deploy'],
  setup(api) {
    api.onBeforeBuild(() => {
      sealFinishedBuild(api, resolveRendererProfile);
      return Promise.resolve();
    });

    api.onBeforeDeploy(async () => {
      const context = api.getAppContext();
      if (getDeployingTarget(context) !== 'node') return;
      const config = api.getNormalizedConfig();
      await assertDeploymentSource(
        await verifyBuildOutputReleaseEnvelope(
          context.distDirectory,
          'node',
          'node',
        ),
        context,
        config.deploy?.releaseEnvelopeRole,
        context.apiOnly ? undefined : resolveRendererProfile?.(config),
      );
    });

    api.onAfterDeploy(async () => {
      const appContext = api.getAppContext();
      if (getDeployingTarget(appContext) !== 'node') {
        return;
      }
      const { appDirectory, distDirectory } = appContext;
      const outputDirectory = getDeployStagingDirectory(appContext, 'node');
      const releaseEnvelope = await emitNodeStagedReleaseEnvelope({
        // The Node deploy output is a copy of dist, so a declared file
        // added output exactly when dist has no file at its path.
        declaredPublicAssets: await resolveAddedDeclaredPublicAssetPaths({
          appDirectory,
          assets: normalizeDeclaredPublicAssets(
            api.getNormalizedConfig().deploy?.node?.publicAssets,
            NODE_PUBLIC_ASSET_SCOPE,
          ),
          generatedRoot: distDirectory,
          scope: NODE_PUBLIC_ASSET_SCOPE,
        }),
        distDirectory,
        outputDirectory,
      });
      if (releaseEnvelope !== undefined) {
        await verifyNodeReleaseEnvelopeStaging({
          outputDirectory,
        });
      }
    });
  },
});
