import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import createManifest from '../../packages/toolkit/ultramodern-create/package.json' with {
  type: 'json',
};
import { nativeRegistryVersion } from '../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';
import { sha256 } from '../ultramodern-artifacts/protocol.mjs';
import {
  authenticateDescriptor as authenticate,
  githubReader as reader,
} from '../ultramodern-artifacts/transport.mjs';
import { bindSupportProtocol } from './protocol-policy.mjs';

/** @template T @param {T} value @returns {T} */
function freeze(value) {
  if (value !== null && typeof value === 'object') {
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
/** @type {Record<string,string>} */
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
    Object.entries(admittedDescriptor.packages).map(([name, artifact]) => {
      const patchPath = patchInventory[name];
      assert(patchPath !== undefined);
      return [
        name,
        {
          version: artifact.version,
          patchPath,
          patchSha256: artifact.patchSha256,
          upstream: artifact.upstream,
        },
      ];
    }),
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

/** @param {Omit<Parameters<typeof reader>[0],'protocol'>} [options] */
export const githubReader = (options = {}) =>
  reader({
    ...options,
    token:
      options.token ?? process.env['GH_TOKEN'] ?? process.env['GITHUB_TOKEN'],
    protocol: supportProtocol,
  });
/** @param {Omit<Parameters<typeof authenticate>[0],'protocol'|'readGithub'> & {token?:string|null|undefined,readGithub?:import('../ultramodern-artifacts/transport.mjs').Reader|undefined}} options */
export const authenticateDescriptor = options =>
  authenticate({
    ...options,
    protocol: supportProtocol,
    readGithub: options.readGithub ?? githubReader(options),
  });

export { nativeRegistryVersion };

/** @typedef {'dependencies'|'devDependencies'|'peerDependencies'|'optionalDependencies'} Block */
/** @param {Partial<Record<Block, Record<string,unknown>>>} manifest @param {string} name */
export function isNativeRegistryRequest(manifest, name) {
  const version = nativeRegistryVersion(name);
  if (version === undefined || version === '') return false;
  /** @type {Block[]} */
  const blocks = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ];
  const requests = blocks
    .map(block => manifest[block]?.[name])
    .filter(request => request !== undefined);
  return requests.length > 0 && requests.every(request => request === version);
}
