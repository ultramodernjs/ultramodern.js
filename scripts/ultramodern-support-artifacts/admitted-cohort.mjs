import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import createManifest from '../../packages/toolkit/ultramodern-create/package.json' with {
  type: 'json',
};
import { EFFECT_VERSION } from '../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';
import { sha256 } from '../ultramodern-artifacts/protocol.mjs';
import {
  authenticateDescriptor as authenticate,
  githubReader as reader,
} from '../ultramodern-artifacts/transport.mjs';
import { bindSupportProtocol } from './protocol-policy.mjs';

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

// The generator's checked-in shipped descriptor admits consumer inputs. The
// next producer recipe may advance independently; it is not consumer authority.
export const admittedDescriptor = freeze(
  structuredClone(createManifest.ultramodern.supportArtifacts),
);
const patchInventory = {
  '@effect/opentelemetry': 'patches/@effect__opentelemetry@4.1.4.patch',
  '@rstest/core':
    'scripts/ultramodern-dependencies/test-peer-corrections/@rstest_core.patch',
  'ioredis-mock':
    'scripts/ultramodern-dependencies/test-peer-corrections/ioredis-mock.patch',
  '@types/ioredis-mock':
    'scripts/ultramodern-dependencies/test-peer-corrections/@types_ioredis-mock.patch',
  '@tanstack/react-router':
    'scripts/ultramodern-renderers/react-router-corrections/react-router-1.170.46.patch',
  'rsbuild-plugin-dts': 'patches/rsbuild-plugin-dts@1.0.7.patch',
};
assert.deepEqual(
  Object.keys(admittedDescriptor.packages).sort(),
  Object.keys(patchInventory).sort(),
  'Admitted support descriptor must match the owned patch inventory',
);
export const inputs = freeze(
  Object.fromEntries(
    Object.entries(admittedDescriptor.packages).map(([name, artifact]) => [
      name,
      {
        version: artifact.version,
        patchPath: patchInventory[name],
        patchSha256: artifact.patchSha256,
        upstream: artifact.upstream,
      },
    ]),
  ),
);
const cohort = Object.fromEntries(
  Object.entries(inputs).map(([name, input]) => [name, input.version]),
);
export const { protocol: supportProtocol, inspectSupportTarball } =
  bindSupportProtocol({ cohort, inputs });
supportProtocol.validateDescriptor(admittedDescriptor);

// No producer qualification callbacks: consumers reconstruct only their
// selected payloads from the shipped provenance and exact owned patch bytes.
export function admittedSupportPackages() {
  return Object.fromEntries(
    Object.entries(inputs).map(([name, input]) => {
      const patchPath = fileURLToPath(
        new URL(`../../${input.patchPath}`, import.meta.url),
      );
      assert.equal(
        sha256(fs.readFileSync(patchPath)),
        input.patchSha256,
        `${name}: admitted support patch changed`,
      );
      return [
        name,
        { patchPath, patchSha256: input.patchSha256, upstream: input.upstream },
      ];
    }),
  );
}

export const githubReader = (options = {}) =>
  reader({
    ...options,
    token: options.token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
    protocol: supportProtocol,
  });
export const authenticateDescriptor = options =>
  authenticate({
    ...options,
    protocol: supportProtocol,
    readGithub: options.readGithub ?? githubReader(options),
  });

// The immutable v4 descriptor still authenticates the old SDK 3 backport.
// Only the exact native release is a registry edge, never a URL or range.
export function nativeTelemetry(manifest, name) {
  if (name !== '@effect/opentelemetry') return false;
  const requests = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]
    .map(block => manifest[block]?.[name])
    .filter(request => request !== undefined);
  return (
    requests.length > 0 && requests.every(request => request === EFFECT_VERSION)
  );
}
