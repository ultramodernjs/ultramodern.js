import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import createManifest from '../../../packages/toolkit/ultramodern-create/package.json' with {
  type: 'json',
};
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

test('the actual release source cohort admits its shipped owners before package preparation', () => {
  const { packages } = collectModernPackages({
    scope: 'bleedingdev',
    prefix: 'modern-js-',
  });
  assert(
    packages.some(
      item => item.packageJson.name === '@modern-js/app-tools-extensions',
    ),
  );
  assert.deepEqual(
    assertReleaseSupportOwners(packages.map(item => item.packageJson)),
    admittedDescriptor,
  );
});

test('release consumers admit the shipped descriptor, not the next producer version', () => {
  assert.equal(supportProtocol.cohort[dts], '1.0.7');
  assert.equal(nextProducer.cohort[dts], '1.1.1');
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
          peerDependencies: { [dts]: '1.1.1' },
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
    descriptor.packages[dts].version = '1.1.1';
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
  assert.throws(() => inspectSupportTarball(bytes('1.1.1')));
});
