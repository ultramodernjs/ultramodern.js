import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import semver from 'semver';
import createManifest from '../../../packages/toolkit/ultramodern-create/package.json' with {
  type: 'json',
};
import {
  NATIVE_REGISTRY_RELEASES,
  RSLIB_CORE_VERSION,
} from '../../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';
import { packFiles } from '../../ultramodern-artifacts/reconstruct.mjs';
import {
  admittedDescriptor,
  inspectSupportTarball,
} from '../../ultramodern-support-artifacts/admitted-cohort.mjs';
import { collectModernPackages } from '../lib/prepare-bleedingdev-packages/rewrite.mjs';
import { authSupportDescriptor } from '../lib/support-artifact-inputs.mjs';
import { assertReleaseSupportOwners } from '../lib/support-release-admission.mjs';

const dts = 'rsbuild-plugin-dts';
const shippedVersion = admittedDescriptor.packages[dts].version;
const foreignVersion = semver.inc(shippedVersion, 'patch');
assert(foreignVersion !== null);

test('only exact native registry releases leave the shipped support cohort', () => {
  for (const [name, version] of Object.entries(NATIVE_REGISTRY_RELEASES)) {
    const owner = {
      name: '@modern-js/native-owner',
      devDependencies: { [name]: version },
      peerDependencies: { [name]: version },
    };
    assert.equal(assertReleaseSupportOwners([owner]), undefined);
    const shipped = Object.entries(admittedDescriptor.packages).find(
      ([key]) => key === name,
    )?.[1];
    assert(shipped !== undefined);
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
  /** @type {{packages: {packageJsonPath: string, packageJson: import('../lib/support-artifact-inputs.mjs').Manifest}[]}} */
  const { packages } = collectModernPackages({
    scope: 'bleedingdev',
    prefix: 'modern-js-',
  });
  const owner = packages.find(
    item => item.packageJson.name === '@modern-js/app-tools-extensions',
  );
  assert(owner !== undefined);
  assert(owner.packageJson.dependencies !== undefined);
  // A correct direct peer is not enough. An incompatible Rslib dependency
  // makes pnpm install a second, unauthenticated declaration plugin.
  const requireFromOwner = createRequire(owner.packageJsonPath);
  const host = requireFromOwner('@rslib/core/package.json');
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

test('release owners must require the shipped DTS peer', () => {
  assert.deepEqual(
    assertReleaseSupportOwners([createManifest]),
    admittedDescriptor,
  );
  const peer = {
    name: '@modern-js/unit-dts-owner',
    peerDependencies: { [dts]: shippedVersion },
    ultramodern: { supportArtifacts: admittedDescriptor },
  };
  assert.deepEqual(assertReleaseSupportOwners([peer]), admittedDescriptor);
  assert.throws(
    () =>
      assertReleaseSupportOwners([
        {
          ...peer,
          peerDependencies: { [dts]: foreignVersion },
        },
      ]),
    /wrong framework peer/,
  );
});

/** @type {Record<string, (descriptor: typeof admittedDescriptor) => void>} */
const mutations = {
  'foreign version': descriptor => {
    descriptor.packages[dts].version = foreignVersion;
  },
  'missing protocol': descriptor => {
    assert(Reflect.deleteProperty(descriptor, 'protocol'));
  },
  'foreign protocol': descriptor => {
    descriptor.protocol = 'ultramodern.native-artifacts.v1';
  },
  'incomplete cohort': descriptor => {
    assert(Reflect.deleteProperty(descriptor.packages, '@rstest/core'));
  },
  'unknown descriptor field': descriptor => {
    Object.assign(descriptor, { skip: true });
  },
  'unknown package field': descriptor => {
    Object.assign(descriptor.packages[dts], { bypass: true });
  },
  'unknown package': descriptor => {
    Object.assign(descriptor.packages, { unknown: descriptor.packages[dts] });
  },
  'foreign provenance': descriptor => {
    descriptor.packages[dts].upstream.request = 'https://evil.invalid/dts.tgz';
  },
  'foreign source commit': descriptor => {
    descriptor.packages['@tanstack/react-router'].upstream.commit = 'b'.repeat(
      40,
    );
  },
  'unreviewed patch': descriptor => {
    descriptor.packages[dts].patchSha256 = 'f'.repeat(64);
  },
};

for (const [label, mutate] of Object.entries(mutations)) {
  test(`admitted consumer rejects ${label} before external authentication`, async () => {
    const descriptor = structuredClone(admittedDescriptor);
    mutate(descriptor);
    const externalRead = () => {
      throw new Error('Unexpected external read');
    };
    await assert.rejects(
      authSupportDescriptor({
        descriptor,
        readGithub: externalRead,
        fetchArtifact: externalRead,
      }),
      { code: 'ERR_ASSERTION' },
    );
  });
}

test('consumer archive inspection rejects a foreign DTS version', () => {
  /** @param {string} version */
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
    inspectSupportTarball(bytes(shippedVersion)).packageJson.version,
    shippedVersion,
  );
  assert.throws(() => inspectSupportTarball(bytes(foreignVersion)));
});
