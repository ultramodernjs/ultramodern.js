import assert from 'node:assert/strict';
import test from 'node:test';
import { cohort } from '../../../scripts/ultramodern-renderers/native-artifacts/protocol.mjs';
import { createOctaneFederationFixtures, editWidget } from './fixtures.mjs';
import {
  assertSourceNativeArchives,
  sourceDevManifest,
} from './source-dev.mjs';

test('a hot update changes exactly one widget marker or fails before writing', () => {
  const { remote } = createOctaneFederationFixtures({
    remoteUrl: 'http://127.0.0.1:3001',
    failures: false,
    development: true,
  });
  const widget = remote['src/components/Widget.tsx'];
  const original = 'Remote native v1';
  const next = 'Remote native v2';
  const update = editWidget(widget, [original, next]);
  assert.notEqual(update, widget);
  assert.equal(editWidget(update, [next, original]), widget);
  assert.throws(() => editWidget(update, [original, next]), /exactly once/);
  assert.throws(
    () => editWidget(widget + widget, [original, next]),
    /exactly once/,
  );
});

test('actual source dev context cannot install historical native candidates or omit shared Core', () => {
  const archives = new Map(
    Object.entries(cohort).map(([name, version]) => [
      name,
      { metadata: { name, version } },
    ]),
  );
  const tools = { '@tsrx/oxc': '0.24.0', typescript: '7.1.2' };
  assertSourceNativeArchives(archives, tools);
  const octane = archives.get('octane');
  assert(octane);
  octane.metadata.version = '0.13.8';
  assert.throws(
    () => assertSourceNativeArchives(archives, tools),
    /Source candidate version/,
  );
  octane.metadata.version = cohort.octane;
  archives.delete('@tanstack/router-core');
  assert.throws(
    () => assertSourceNativeArchives(archives, tools),
    /Missing exact native candidate archive/,
  );
});

const fixture = {
  name: 'source-dev-consumer',
  private: true,
  dependencies: {
    '@modern-js/renderer-octane': 'workspace',
    octane: '0.13.8',
  },
};
const requests = () => ({
  '@modern-js/renderer-octane': 'file:/owned/renderer-octane.tgz',
  octane: 'file:/owned/octane.tgz',
  typescript: '7.1.2',
  '@types/node': '26.6.5',
  '@module-federation/runtime': 'npm:@bleedingdev/mf-runtime@2.9.3',
});

test('selects real normal archive requests without inventing a release identity', () => {
  const packageRequests = requests();
  const manifest = sourceDevManifest(fixture, { packageRequests });
  assert.deepEqual(manifest.dependencies, packageRequests);
  assert.equal(manifest.name, fixture.name);
  assert.equal(manifest.version, undefined);
  assert.equal(manifest.pnpm, undefined);
  assert.equal(fixture.dependencies['@modern-js/renderer-octane'], 'workspace');
});

for (const request of [
  'workspace:*',
  'link:../octane',
  'catalog:',
  '^0.13.8',
  '*',
])
  test(`rejects ${request} instead of silently source-linking or floating`, () => {
    assert.throws(() =>
      sourceDevManifest(fixture, {
        packageRequests: { ...requests(), octane: request },
      }),
    );
  });

test('missing candidate request cannot fall back to the old fixture pin', () => {
  const { octane: _omitted, ...packageRequests } = requests();
  assert.throws(() => sourceDevManifest(fixture, { packageRequests }));
});

test('real source dev apps directly supply the explicitly selected shared core archive', () => {
  const fixtures = createOctaneFederationFixtures({
    remoteUrl: 'http://127.0.0.1:3001',
    failures: false,
    development: true,
  });
  const coreArchive = `file:/owned/tanstack-router-core-${cohort['@tanstack/router-core']}.tgz`;
  for (const label of /** @type {const} */ (['host', 'remote'])) {
    const original = JSON.parse(fixtures[label]['package.json']);
    const packageRequests = Object.fromEntries(
      Object.keys(original.dependencies).map(name => [
        name,
        `file:/owned/${name.replaceAll('/', '-')}.tgz`,
      ]),
    );
    const selected = sourceDevManifest(original, {
      packageRequests: {
        ...packageRequests,
        '@tanstack/router-core': coreArchive,
      },
    });
    assert.equal(selected.dependencies['@tanstack/router-core'], coreArchive);
    assert.deepEqual(selected.dependencies, {
      ...packageRequests,
      '@tanstack/router-core': coreArchive,
    });
    assert.deepEqual(original, JSON.parse(fixtures[label]['package.json']));
    const withoutCore = sourceDevManifest(original, { packageRequests });
    assert.deepEqual(withoutCore.dependencies, packageRequests);
  }
});
