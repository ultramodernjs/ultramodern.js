import { writeAppApiFiles } from './api/write-app-api';
import {
  createAppEnvDts,
  createAppRuntimeConfig,
  createAppStyles,
  createShellFrameComponent,
  createTailwindConfig,
} from './app-files';
import type { UltramodernBridgeConfig } from './bridge-config';
import {
  createFederatedComponentsRegistry,
  createLayout,
  createRemoteEntry,
  createRemoteExposeComponent,
  createRemoteExposeFragmentPage,
  createRemotePage,
  createShellPage,
  createShellRemoteComponents,
  createShellWorkerRemoteComponents,
  remoteComponentOutputPath,
} from './demo-components';
import {
  appEmitsBrowserUi,
  appHasApi,
  appI18nNamespace,
  createShellHost,
  distributedSsrExposes,
  distributedSsrFragmentSlug,
  resolveRemoteRefs,
} from './descriptors';
import { writeFile, writeJson } from './fs-io';
import { createAppPublicLocaleMessages } from './locales';
import {
  createAppModernConfig,
  createBackendModuleFederationConfig,
  createRemoteModuleFederationConfig,
  createShellModuleFederationConfig,
  createUltramodernBuildArtifactJson,
  createUltramodernBuildModule,
  createUltramodernBuildReexportModule,
} from './module-federation';
import { writeNativeApp } from './native-app';
import {
  createAppMfTypesTsConfig,
  createAppPackage,
  createAppTsConfig,
} from './package-json';
import { createPublicWebAppArtifacts } from './public-surface';
import { hasNativeAppGeneration } from './renderer-generations';
import { resolveWorkspaceRenderer } from './renderer-profile';
import type { ResolvedPackageSource, WorkspaceApp } from './types';

type WriteAppContext = {
  targetDir: string;
  scope: string;
  resolvedApp: WorkspaceApp;
  packageSource: ResolvedPackageSource;
  enableTailwind: boolean;
  /** Whether this app emits browser/UI artifacts (false for `api-only`). */
  emitsUi: boolean;
  remotes: WorkspaceApp[];
  /** Complete caller inventory for backend and API package dependencies. */
  availableRemotes: WorkspaceApp[];
  bridge: UltramodernBridgeConfig | undefined;
  publicWeb: ReturnType<typeof createPublicWebAppArtifacts>;
  writeAppFile: (relativePath: string, content: string) => void;
};
export function writeApp(
  targetDir: string,
  scope: string,
  app: WorkspaceApp,
  packageSource: ResolvedPackageSource,
  enableTailwind: boolean,
  remotes: WorkspaceApp[] = [],
  bridge?: UltramodernBridgeConfig,
) {
  // The primary shell derives its host identity (and merged verticalRefs) from
  // createShellHost. Additional shells (G28) keep their own descriptor identity
  // — id / directory / mfName / port / verticalRefs — so multiple shells never
  // collapse onto the primary shell's identity.
  const host = app.kind === 'shell' ? createShellHost(remotes) : undefined;
  const resolvedApp =
    host !== undefined && app.id === host.id
      ? {
          ...host,
          ...app,
          ...(app.verticalRefs === undefined && host.verticalRefs !== undefined
            ? { verticalRefs: host.verticalRefs }
            : {}),
        }
      : app;
  const renderer = resolveWorkspaceRenderer(resolvedApp);
  if (hasNativeAppGeneration(renderer)) {
    if (bridge !== undefined)
      throw new Error(
        `Renderer ${renderer} does not support React bridge configuration.`,
      );
    writeNativeApp(
      targetDir,
      scope,
      resolvedApp,
      packageSource,
      enableTailwind,
      remotes,
    );
    return;
  }
  const emitsUi = appEmitsBrowserUi(resolvedApp);
  // A headless (api-only) unit never emits Tailwind CSS (G2a).
  const appTailwind = enableTailwind && emitsUi;
  // A shell composes only the remotes its verticalRefs name (G28); other
  // unit kinds receive the caller-provided remote set unchanged.
  const resolvedRemotes =
    resolvedApp.kind === 'shell'
      ? resolveRemoteRefs(resolvedApp, remotes)
      : remotes;
  const publicWeb = createPublicWebAppArtifacts(resolvedApp);
  const writeAppFile = (relativePath: string, content: string) => {
    writeFile(targetDir, `${resolvedApp.directory}/${relativePath}`, content);
  };
  const context: WriteAppContext = {
    targetDir,
    scope,
    resolvedApp,
    packageSource,
    enableTailwind: appTailwind,
    emitsUi,
    remotes: resolvedRemotes,
    availableRemotes: remotes,
    bridge,
    publicWeb,
    writeAppFile,
  };

  writeAppConfigFiles(context);
  writeAppLocaleAndStyleFiles(context);
  writeAppFederationConfigFiles(context);
  writeAppRouteAndShellFiles(context);
  writeAppApiFiles(context);
  writeAppRemoteExposeFiles(context);
}

function writeAppConfigFiles({
  targetDir,
  scope,
  resolvedApp,
  packageSource,
  enableTailwind,
  emitsUi,
  remotes,
  availableRemotes,
  bridge,
  publicWeb,
}: WriteAppContext) {
  writeJson(
    targetDir,
    `${resolvedApp.directory}/package.json`,
    createAppPackage(
      scope,
      resolvedApp,
      packageSource,
      enableTailwind,
      availableRemotes,
      bridge,
    ),
  );
  writeJson(
    targetDir,
    `${resolvedApp.directory}/tsconfig.json`,
    createAppTsConfig(resolvedApp, remotes),
  );
  writeJson(
    targetDir,
    `${resolvedApp.directory}/tsconfig.mf-types.json`,
    createAppMfTypesTsConfig(resolvedApp),
  );
  if (emitsUi) {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/src/modern-app-env.d.ts`,
      createAppEnvDts(resolvedApp, remotes, scope),
    );
  }
  if (resolvedApp.surfaceProfile !== 'api-only') {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/src/ultramodern-build.ts`,
      createUltramodernBuildReexportModule(resolvedApp),
    );
  }
  writeFile(
    targetDir,
    `${resolvedApp.directory}/shared/ultramodern-build.ts`,
    createUltramodernBuildModule(scope, resolvedApp),
  );
  // New UI source is authored before its sole config evaluation. Its strict
  // artifact is created only after the owning entry resolver supplies bindings.
  if (!emitsUi || resolvedApp.routerBindings !== undefined) {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/shared/ultramodern-build.json`,
      createUltramodernBuildArtifactJson(scope, resolvedApp),
    );
  }
  if (emitsUi) {
    writeFile(
      targetDir,
      publicWeb.jsonLdHelperFile.path,
      publicWeb.jsonLdHelperFile.content,
    );
    writeFile(
      targetDir,
      publicWeb.routeMetadataFile.path,
      publicWeb.routeMetadataFile.content,
    );
    writeFile(
      targetDir,
      publicWeb.routeHeadFile.path,
      publicWeb.routeHeadFile.content,
    );
  }
  writeFile(
    targetDir,
    `${resolvedApp.directory}/modern.config.ts`,
    createAppModernConfig(resolvedApp, enableTailwind),
  );
  if (emitsUi) {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/src/modern.runtime.ts`,
      createAppRuntimeConfig(resolvedApp, scope, remotes),
    );
  }
}

function writeAppLocaleAndStyleFiles({
  targetDir,
  scope,
  resolvedApp,
  enableTailwind,
  emitsUi,
  remotes,
}: WriteAppContext) {
  writeJson(
    targetDir,
    `${resolvedApp.directory}/locales/en/translation.json`,
    createAppPublicLocaleMessages(resolvedApp, 'en', remotes),
  );
  writeJson(
    targetDir,
    `${resolvedApp.directory}/locales/en/${appI18nNamespace(resolvedApp)}.json`,
    createAppPublicLocaleMessages(resolvedApp, 'en', remotes),
  );
  writeJson(
    targetDir,
    `${resolvedApp.directory}/locales/cs/translation.json`,
    createAppPublicLocaleMessages(resolvedApp, 'cs', remotes),
  );
  writeJson(
    targetDir,
    `${resolvedApp.directory}/locales/cs/${appI18nNamespace(resolvedApp)}.json`,
    createAppPublicLocaleMessages(resolvedApp, 'cs', remotes),
  );
  if (emitsUi) {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/src/routes/index.css`,
      createAppStyles(enableTailwind, scope, resolvedApp),
    );
  }
  if (enableTailwind) {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/tailwind.config.ts`,
      createTailwindConfig(),
    );
  }
}

function writeAppFederationConfigFiles({
  targetDir,
  scope,
  resolvedApp,
  emitsUi,
  remotes,
}: WriteAppContext) {
  // A headless (api-only) unit exposes no browser Module Federation surface, so
  // it emits no browser `module-federation.config.ts` (G2a). It still exposes
  // its backend federation container below.
  if (emitsUi) {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/module-federation.config.ts`,
      resolvedApp.kind === 'shell'
        ? createShellModuleFederationConfig(scope, resolvedApp, remotes)
        : createRemoteModuleFederationConfig(scope, resolvedApp, remotes),
    );
  }
  if (appHasApi(resolvedApp)) {
    writeFile(
      targetDir,
      `${resolvedApp.directory}/backend-federation.config.ts`,
      createBackendModuleFederationConfig(resolvedApp),
    );
  }
}

function writeAppRouteAndShellFiles({
  targetDir,
  scope,
  resolvedApp,
  emitsUi,
  remotes,
  publicWeb,
  writeAppFile,
}: WriteAppContext) {
  // A headless (api-only) unit emits no UI routes/pages/public surfaces (G2a).
  if (!emitsUi) {
    return;
  }
  if ((resolvedApp.verticalRefs?.length ?? 0) > 0) {
    writeAppFile(
      'src/federated-components.tsx',
      createFederatedComponentsRegistry(scope, resolvedApp, remotes),
    );
    writeAppFile(
      'src/federated-components.worker.tsx',
      createFederatedComponentsRegistry(scope, resolvedApp, remotes, true),
    );
  }
  writeAppFile('src/routes/layout.tsx', createLayout(resolvedApp.id));
  writeAppFile(
    'src/routes/[lang]/page.tsx',
    resolvedApp.kind === 'shell'
      ? createShellPage(resolvedApp, remotes.filter(appEmitsBrowserUi))
      : createRemotePage(resolvedApp),
  );
  for (const generatedFile of publicWeb.routeMetaFiles) {
    writeFile(targetDir, generatedFile.path, generatedFile.content);
  }
  for (const generatedFile of publicWeb.routeAliasFiles) {
    writeFile(targetDir, generatedFile.path, generatedFile.content);
  }

  if (resolvedApp.kind === 'shell') {
    writeAppFile(
      'src/routes/vertical-components.tsx',
      createShellRemoteComponents(
        resolvedApp,
        remotes.filter(appEmitsBrowserUi),
      ),
    );
    writeAppFile(
      'src/routes/vertical-components.worker.tsx',
      createShellWorkerRemoteComponents(
        resolvedApp,
        remotes.filter(appEmitsBrowserUi),
      ),
    );
    writeAppFile(
      'src/routes/shell-frame.tsx',
      createShellFrameComponent(resolvedApp),
    );
  } else {
    for (const expose of distributedSsrExposes(resolvedApp)) {
      writeAppFile(
        `src/routes/[lang]/_mf/fragment/${distributedSsrFragmentSlug(expose)}/page.tsx`,
        createRemoteExposeFragmentPage(resolvedApp, expose),
      );
    }
  }
}

function writeAppRemoteExposeFiles({
  resolvedApp,
  emitsUi,
  writeAppFile,
}: WriteAppContext) {
  if (resolvedApp.kind === 'vertical' && emitsUi) {
    writeAppFile('src/federation-entry.tsx', createRemoteEntry(resolvedApp));
    for (const expose of Object.keys(resolvedApp.exposes ?? {})) {
      const outputPath = remoteComponentOutputPath(resolvedApp, expose);

      if (outputPath !== undefined && outputPath !== '') {
        writeAppFile(
          outputPath.slice(resolvedApp.directory.length + 1),
          createRemoteExposeComponent(resolvedApp, expose),
        );
      }
    }
  }
}
