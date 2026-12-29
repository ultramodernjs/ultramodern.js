import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { OCTANE_RUNTIME_PROFILE } from '../src/index.ts';
import { octaneProfile } from '../src/plugin/profile.ts';

const manifest = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const nativeArtifacts = manifest.ultramodern.nativeArtifacts.packages;

test('generated applications use the renderer serialization dependencies', () => {
  for (const name of ['seroval', 'seroval-plugins']) {
    assert.equal(octaneProfile.dependencies[name], manifest.dependencies[name]);
  }
});

test('generated applications install the native archives the renderer admits', () => {
  const { compiler, hydration, router } = octaneProfile;
  for (const [name, version] of /** @type {const} */ ([
    [compiler.name, compiler.version],
    [hydration.name, hydration.version],
    [router.name, router.version],
    [router.coreName, router.coreVersion],
  ])) {
    assert.equal(version, nativeArtifacts[name].version, name);
    assert.equal(
      octaneProfile.dependencies[name],
      nativeArtifacts[name].request,
      name,
    );
  }
  const installedRouter = JSON.parse(
    fs.readFileSync(
      new URL(`../node_modules/${router.name}/package.json`, import.meta.url),
      'utf8',
    ),
  );
  assert.deepEqual(OCTANE_RUNTIME_PROFILE, {
    renderer: 'octane',
    runtime: hydration.version,
    router: router.version,
    routerCore: router.coreVersion,
    history: installedRouter.dependencies['@tanstack/history'],
  });
});
