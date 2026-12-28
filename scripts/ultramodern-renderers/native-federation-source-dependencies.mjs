import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const exactVersion =
  /^(?:\d+\.){2}\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

/**
 * @typedef {{name?:string,version?:string,dependencies?:Record<string,string>,devDependencies?:Record<string,string>,peerDependencies?:Record<string,string>}} Manifest
 * @param {Manifest} manifest
 * @param {string} name
 */
function declaredRequest(manifest, name) {
  const request =
    manifest.dependencies?.[name] ??
    manifest.devDependencies?.[name] ??
    manifest.peerDependencies?.[name];
  assert(
    typeof request === 'string' && request.length > 0,
    `${manifest.name} must declare ${name}`,
  );
  return request;
}

/** @param {string} owner @param {Manifest} manifest @param {string} name */
async function resolveDependency(owner, manifest, name) {
  const request = declaredRequest(manifest, name);
  const entry = await fs.realpath(createRequire(owner).resolve(name));
  let directory = path.dirname(entry);
  for (;;) {
    /** @type {Manifest | undefined} */
    let metadata;
    try {
      metadata = JSON.parse(
        await fs.readFile(path.join(directory, 'package.json'), 'utf8'),
      );
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
    }
    const named = Boolean(metadata?.name);
    if (metadata !== undefined && named) {
      assert.equal(metadata.name, name, `${name} resolved to another package`);
      assert(
        typeof metadata.version === 'string' && metadata.version.length > 0,
        `${name} omitted its installed version`,
      );
      if (exactVersion.test(request))
        assert.equal(
          metadata.version,
          request,
          `${name} differs from its owner's exact dependency pin`,
        );
      return { root: directory, version: metadata.version, entry, metadata };
    }
    const parent = path.dirname(directory);
    assert.notEqual(parent, directory, `Cannot find ${name} package metadata`);
    directory = parent;
  }
}

/** Follow the workspace plugin's declared graph instead of scanning the store.
 * @param {string} root */
export async function resolveSourceFederationDependencies(root) {
  const owner = path.join(
    root,
    'packages/solutions/app-tools-extensions/package.json',
  );
  /** @type {Manifest} */
  const ownerManifest = JSON.parse(await fs.readFile(owner, 'utf8'));
  assert.equal(ownerManifest.name, '@modern-js/app-tools-extensions');
  const plugin = await resolveDependency(
    owner,
    ownerManifest,
    '@module-federation/modern-js-v3',
  );
  const [enhanced, node] = await Promise.all([
    resolveDependency(
      plugin.entry,
      plugin.metadata,
      '@module-federation/enhanced',
    ),
    resolveDependency(plugin.entry, plugin.metadata, '@module-federation/node'),
  ]);
  /** @param {typeof enhanced} dependency */
  const evidence = dependency => ({
    root: dependency.root,
    version: dependency.version,
    entry: dependency.entry,
  });
  return { enhanced: evidence(enhanced), node: evidence(node) };
}
