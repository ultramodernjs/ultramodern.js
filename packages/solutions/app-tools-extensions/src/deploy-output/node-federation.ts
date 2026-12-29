import fs from 'node:fs/promises';
import path from 'node:path';
import {
  MODULE_FEDERATION_MANIFEST_FILE,
  ROUTE_MANIFEST_FILE,
} from '../cloudflare/constants';
import {
  createFederationRouteCss,
  FEDERATION_ROUTE_CSS_FILE,
} from '../cloudflare/federation';
import { resolveBrowserFederationDemand } from '../module-federation-config/demand';

async function readManifest(root: string, name: string): Promise<unknown> {
  const file = path.join(root, name);
  try {
    if (!(await fs.lstat(file)).isFile()) {
      throw new Error(`Expected a regular file for ${name}.`);
    }
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/** A Worker shell can compose a Node producer, but must never read its route graph. */
export async function nodeFederationRouteCss(root: string) {
  const config = await readManifest(root, MODULE_FEDERATION_MANIFEST_FILE);
  if (!resolveBrowserFederationDemand({ config }).producer) return undefined;
  const projection = createFederationRouteCss(
    await readManifest(root, ROUTE_MANIFEST_FILE),
  );
  return projection.css.length === 0 ? undefined : JSON.stringify(projection);
}

export async function stageNodeFederationRouteCss(root: string) {
  const css = await nodeFederationRouteCss(root);
  if (css !== undefined) {
    await fs.writeFile(path.join(root, FEDERATION_ROUTE_CSS_FILE), css, {
      flag: 'wx',
    });
  }
}
