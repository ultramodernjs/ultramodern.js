import assert from 'node:assert/strict';

export const sharedCoreVersion = '1.171.39';

/**
 * @typedef {{name:string, version:string, dependencies:Record<string,string>, peerDependencies:Record<string,string>}} AdapterManifest
 */

/**
 * @param {AdapterManifest} original
 */
export function sharedCoreManifest(original) {
  const manifest = structuredClone(original);
  delete manifest.dependencies['@tanstack/router-core'];
  Object.assign(manifest.dependencies, {
    '@tanstack/history': '1.162.5',
    '@tanstack/store': '0.11.2',
  });
  manifest.peerDependencies['@tanstack/router-core'] = sharedCoreVersion;
  return manifest;
}

/** @param {Partial<AdapterManifest> & {peerDependenciesMeta?:unknown}} manifest */
export function assertSharedCoreManifest(manifest) {
  assert.equal(manifest.name, '@octanejs/tanstack-router');
  assert.equal(
    manifest.version,
    '0.3.6',
    'Octane 0.20.0 qualifies exactly @octanejs/tanstack-router@0.3.6',
  );
  assert.equal(
    manifest.peerDependencies?.['@tanstack/router-core'],
    sharedCoreVersion,
    'Native router must require the selected exact shared core',
  );
  assert(
    !Object.hasOwn(manifest.dependencies ?? {}, '@tanstack/router-core'),
    'Native router must not install a private router-core',
  );
  const meta = manifest.peerDependenciesMeta;
  const peer =
    typeof meta === 'object' && meta !== null && '@tanstack/router-core' in meta
      ? meta['@tanstack/router-core']
      : undefined;
  assert(
    !(
      typeof peer === 'object' &&
      peer !== null &&
      'optional' in peer &&
      Boolean(peer.optional)
    ),
    'Native router shared core peer must be required',
  );
  assert.equal(manifest.dependencies?.['@tanstack/history'], '1.162.5');
  assert.equal(manifest.dependencies?.['@tanstack/store'], '0.11.2');
  assert.equal(manifest.dependencies?.['isbot'], '^5.1.22');
  assert.equal(
    manifest.peerDependencies?.['octane'],
    '^0.20.0',
    'Adapter must require octane ^0.20.0',
  );
}
