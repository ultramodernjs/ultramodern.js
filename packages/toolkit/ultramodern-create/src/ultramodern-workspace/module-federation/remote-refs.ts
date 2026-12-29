import {
  createCloudflarePublicUrlEnv,
  createCloudflareWorkerName,
  createRemoteManifestEnv,
  remoteDependencyAlias,
  resolveRemoteRefs,
} from '../descriptors';
import type { WorkspaceApp } from '../types';

export function createModuleFederationRemoteUrlHelpers(
  app: WorkspaceApp,
  remotes: WorkspaceApp[] = [],
  includeAppToolsImport = true,
): string {
  if (resolveRemoteRefs(app, remotes).length === 0) {
    return '';
  }

  return includeAppToolsImport
    ? "import { createRemoteManifestUrl } from '@modern-js/app-tools-extensions/config';\n\n"
    : '';
}

export function createModuleFederationRemotesConfig(
  scope: string,
  app: WorkspaceApp,
  remotes: WorkspaceApp[] = [],
): string {
  const remoteEntries = resolveRemoteRefs(app, remotes)
    .toSorted((left, right) =>
      remoteDependencyAlias(left).localeCompare(remoteDependencyAlias(right)),
    )
    .map(remote => {
      const key = remoteDependencyAlias(remote);
      const property = /^[a-zA-Z_$][\w$]*$/u.test(key)
        ? key
        : JSON.stringify(key);
      return `    ${property}: createRemoteManifestUrl({
      manifestEnv: ${JSON.stringify(createRemoteManifestEnv(remote))},
      mfName: ${JSON.stringify(remote.mfName)},
      port: ${remote.port},
      workspace: {
        from: import.meta.url,
        id: ${JSON.stringify(remote.id)},
        portEnv: ${JSON.stringify(remote.portEnv)},
      },
      publicUrlEnv: ${JSON.stringify(createCloudflarePublicUrlEnv(remote))},
      workerName: ${JSON.stringify(createCloudflareWorkerName(scope, remote))},
    }),`;
    })
    .join('\n');

  if (remoteEntries.length === 0) {
    return '';
  }

  return `  remotes: {
${remoteEntries}
  },
`;
}
