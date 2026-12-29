import { fs, upath as path } from '@modern-js/utils';
import {
  MODULE_FEDERATION_MANIFEST_FILE,
  ROUTE_MANIFEST_FILE,
} from '../cloudflare/constants';
import {
  createFederationRouteCss,
  FEDERATION_ROUTE_CSS_FILE,
} from '../cloudflare/federation';
import { resolveBrowserFederationDemand } from '../module-federation-config/demand';
import {
  isMissingPathError,
  readJson,
} from '../release-envelope/framework-files';

function readManifest(root: string, name: string) {
  return readJson(path.join(root, name)).catch((error: unknown) => {
    if (isMissingPathError(error)) return undefined;
    throw error;
  });
}

/** A Worker shell can compose a Node producer, but must never read its route graph. */
export function nodeFederationRouteCss(root: string) {
  return readManifest(root, MODULE_FEDERATION_MANIFEST_FILE).then(config => {
    if (!resolveBrowserFederationDemand({ config }).producer) return undefined;
    return readManifest(root, ROUTE_MANIFEST_FILE).then(routes => {
      const projection = createFederationRouteCss(routes);
      return projection.css.length === 0
        ? undefined
        : JSON.stringify(projection);
    });
  });
}

export function stageNodeFederationRouteCss(root: string) {
  return nodeFederationRouteCss(root).then(css => {
    if (css === undefined) return;
    return fs.promises.writeFile(
      path.join(root, FEDERATION_ROUTE_CSS_FILE),
      css,
      { flag: 'wx' },
    );
  });
}
