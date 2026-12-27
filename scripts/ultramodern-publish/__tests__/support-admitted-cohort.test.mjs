import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import semver from 'semver';
import createManifest from '../../../packages/toolkit/ultramodern-create/package.json' with {
  type: 'json',
};
import {
  EFFECT_VERSION,
  RSLIB_CORE_VERSION,
} from '../../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';
import { packFiles } from '../../ultramodern-artifacts/reconstruct.mjs';
import {
  admittedDescriptor,
  admittedSupportPackages,
  inspectSupportTarball,
  supportProtocol,
} from '../../ultramodern-support-artifacts/admitted-cohort.mjs';
import { supportProtocol as nextProducer } from '../../ultramodern-support-artifacts/protocol.mjs';
import { collectModernPackages } from '../lib/prepare-bleedingdev-packages/rewrite.mjs';
import { authSupportDescriptor } from '../lib/support-artifact-inputs.mjs';
import { assertReleaseSupportOwners } from '../lib/support-release-admission.mjs';

const dts = 'rsbuild-plugin-dts';

test('only exact native registry releases leave the shipped support cohort', () => {
  for (const [name, version] of Object.entries({
    '@effect/opentelemetry': EFFECT_VERSION,
    '@rstest/core': '1.0.0',
    'ioredis-mock': '9.0.0',
    '@types/ioredis-mock': '8.2.9',
  })) {
    const owner = {
      name: '@modern-js/native-owner',
      devDependencies: { [name]: version },
      peerDependencies: { [name]: version },
    };
    assert.equal(assertReleaseSupportOwners([owner]), undefined);
    const shipped = admittedDescriptor.packages[name];
    assert(Object.isFrozen(shipped));
    assert.notEqual(shipped.version, version);
    for (const request of [
      '99.0.0',
      `^${version}`,
      `npm:${name}@${version}`,
      shipped.request,
    ]) {
      assert.throws(
        () =>
          assertReleaseSupportOwners([
            { ...owner, peerDependencies: { [name]: request } },
          ]),
        /support descriptor required/,
      );
    }
  }
});

test('the actual release source cohort admits its shipped owners before package preparation', () => {
  const { packages } = collectModernPackages({
    scope: 'bleedingdev',
    prefix: 'modern-js-',
  });
  const owner = packages.find(
    item => item.packageJson.name === '@modern-js/app-tools-extensions',
  );
  assert(owner);
  // A correct direct peer is not enough. An incompatible Rslib dependency
  // makes pnpm install a second, unauthenticated declaration plugin.
  const require = createRequire(owner.packageJsonPath);
  const host = require('@rslib/core/package.json');
  assert.equal(host.version, owner.packageJson.dependencies['@rslib/core']);
  assert.equal(host.version, RSLIB_CORE_VERSION);
  assert.ok(
    semver.satisfies(
      admittedDescriptor.packages[dts].version,
      host.dependencies[dts],
    ),
    `Rslib ${host.version} requires ${dts}@${host.dependencies[dts]}`,
  );
  assert.deepEqual(
    assertReleaseSupportOwners(packages.map(item => item.packageJson)),
    admittedDescriptor,
  );
});

test('release consumers admit the shipped descriptor, not the next producer version', () => {
  assert.equal(supportProtocol.cohort[dts], '1.0.7');
  assert.equal(nextProducer.cohort[dts], '1.1.4');
  assert.deepEqual(
    admittedDescriptor,
    createManifest.ultramodern.supportArtifacts,
  );
  assert.deepEqual(
    assertReleaseSupportOwners([createManifest]),
    admittedDescriptor,
  );
  const peer = {
    name: '@modern-js/unit-dts-owner',
    peerDependencies: { [dts]: '1.0.7' },
    ultramodern: { supportArtifacts: admittedDescriptor },
  };
  assert.deepEqual(assertReleaseSupportOwners([peer]), admittedDescriptor);
  assert.throws(
    () =>
      assertReleaseSupportOwners([
        {
          ...peer,
          peerDependencies: { [dts]: nextProducer.cohort[dts] },
        },
      ]),
    /wrong framework peer/,
  );
  assert.throws(
    () => nextProducer.validateDescriptor(admittedDescriptor),
    /version/,
  );
});

test('admitted reconstruction uses the exact owned shipped patch and provenance', () => {
  const packages = admittedSupportPackages();
  for (const [name, artifact] of Object.entries(admittedDescriptor.packages)) {
    assert.deepEqual(packages[name].upstream, artifact.upstream);
    assert.equal(
      supportProtocol.sha256(fs.readFileSync(packages[name].patchPath)),
      artifact.patchSha256,
    );
  }
  assert(
    packages[dts].patchPath.endsWith('/patches/rsbuild-plugin-dts@1.0.7.patch'),
  );
  assert.equal(
    packages[dts].upstream.request,
    admittedDescriptor.packages[dts].upstream.request,
  );
});

for (const [label, mutate] of Object.entries({
  'next version': descriptor => {
    descriptor.packages[dts].version = nextProducer.cohort[dts];
  },
  'unknown package': descriptor => {
    descriptor.packages.unknown = descriptor.packages[dts];
  },
  'foreign provenance': descriptor => {
    descriptor.packages[dts].upstream.request = 'https://evil.invalid/dts.tgz';
  },
  'unreviewed patch': descriptor => {
    descriptor.packages[dts].patchSha256 = 'f'.repeat(64);
  },
})) {
  test(`admitted consumer rejects ${label} before external authentication`, async () => {
    const descriptor = structuredClone(admittedDescriptor);
    mutate(descriptor);
    let contacted = false;
    await assert.rejects(
      authSupportDescriptor({
        descriptor,
        readGithub() {
          contacted = true;
          throw new Error('must not reach transport');
        },
        fetchArtifact() {
          contacted = true;
          throw new Error('must not reach transport');
        },
      }),
    );
    assert.equal(contacted, false);
  });
}

test('consumer archive inspection rejects the next producer version', () => {
  const bytes = version =>
    packFiles(
      new Map([
        [
          'package.json',
          {
            bytes: Buffer.from(JSON.stringify({ name: dts, version })),
            mode: 0o644,
          },
        ],
      ]),
    );
  assert.equal(
    inspectSupportTarball(bytes('1.0.7')).packageJson.version,
    '1.0.7',
  );
  assert.throws(() => inspectSupportTarball(bytes(nextProducer.cohort[dts])));
});
