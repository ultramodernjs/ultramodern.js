import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateRecipe,
  verifySourceQualification,
} from '../ultramodern-artifacts/reconstruct.mjs';
import { qualifyOtel } from '../ultramodern-dependencies/otel-corrections/portable.mjs';
import { qualifyPeerCorrections } from '../ultramodern-dependencies/test-peer-corrections/qualify.mjs';
import { qualifyReactSupport } from '../ultramodern-renderers/react-router-corrections/support-adapter.mjs';
import { qualifyDtsPlugin } from './dts-plugin.mjs';
import { inputs, supportProtocol as protocol } from './protocol.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const peers = ['@rstest/core', 'ioredis-mock', '@types/ioredis-mock'];
export function readRecipes() {
  const packages = Object.fromEntries(
    Object.keys(protocol.cohort).map(name => {
      const input = inputs[name];
      const patchPath = path.join(root, input.patchPath);
      assert.equal(
        protocol.sha256(fs.readFileSync(patchPath)),
        input.patchSha256,
        `${name}: owning patch changed; freeze a reviewed handoff`,
      );
      return [
        name,
        { patchPath, patchSha256: input.patchSha256, upstream: input.upstream },
      ];
    }),
  );
  return packages;
}
/** @param {string} workDirectory */
function context(workDirectory) {
  assert(path.isAbsolute(workDirectory));
  assert(fs.statSync(workDirectory).isDirectory());
  const home = process.env['HOME'];
  let storeDirectory = process.env['SUPPORT_PNPM_STORE'];
  if (storeDirectory === undefined) {
    assert(home);
    storeDirectory = path.join(home, '.local/share/pnpm/store');
  }
  const toolchain = {
    node: process.execPath,
    pnpm: process.env['SUPPORT_PNPM_BINARY'] ?? 'pnpm',
    storeDirectory,
  };
  assert(
    path.isAbsolute(toolchain.storeDirectory),
    'Absolute external pnpm store required',
  );
  assert(
    path.relative(workDirectory, toolchain.storeDirectory).startsWith('..'),
    'Package store must be outside qualification scratch',
  );
  assert.equal(process.versions.node, '26.15.1');
  return { toolchain, workDirectory };
}
/** @param {Awaited<ReturnType<typeof qualifyPeerCorrections>>} result */
function peerEvidence(result) {
  assert(
    result.gates && result.artifacts.length === 3,
    'metadata owning gates/closed3 receipt required',
  );
  /** @type {Record<string, {sourceArchiveBytes: Buffer, builtPatchBytes: Buffer, licenseBytes: Buffer}>} */
  const evidence = {};
  for (const item of result.artifacts) {
    assert(peers.includes(item.name));
    assert.equal(item.version, protocol.cohort[item.name]);
    assert.equal(
      item.upstream.authentication.scheme,
      'npm-registry-ecdsa-sha256+sha512',
    );
    const license = item.licenses.find(
      license => license.path === inputs[item.name].upstream.licensePath,
    );
    assert(license);
    evidence[item.name] = {
      sourceArchiveBytes: Buffer.from(item.upstream.archiveBytes),
      builtPatchBytes: Buffer.from(item.patchBytes),
      licenseBytes: Buffer.from(license.bytes),
    };
  }
  return evidence;
}
export function releaseRecipe() {
  /** @satisfies {import('../ultramodern-artifacts/reconstruct.mjs').Recipe} */
  const recipe = {
    packages: readRecipes(),
    async qualifySource({ workDirectory }) {
      assert(workDirectory !== undefined, 'Qualification scratch required');
      const { toolchain } = context(workDirectory);
      const metadata = await qualifyPeerCorrections({
        workDirectory,
        toolchain,
      });
      const otel = await qualifyOtel({
        workDirectory: path.join(
          workDirectory,
          `support-otel-${process.pid}-${Date.now()}`,
        ),
        toolchain,
      });
      const react = await qualifyReactSupport({ workDirectory, toolchain });
      const dts = await qualifyDtsPlugin({ workDirectory, toolchain });
      const evidence = {
        '@tanstack/react-router': react,
        ...peerEvidence(metadata),
        '@effect/opentelemetry': otel,
        'rsbuild-plugin-dts': dts,
      };
      verifySourceQualification({ protocol, recipe, evidence });
      return evidence;
    },
    /** @param {{directory: string, manifest: import('../ultramodern-artifacts/transport.mjs').Manifest, workDirectory: string | undefined}} options */
    async qualifyPacked({ directory, manifest, workDirectory }) {
      protocol.validateManifest(manifest);
      assert(workDirectory !== undefined, 'Qualification scratch required');
      const { toolchain } = context(workDirectory);
      const payloads = new Map(
        Object.entries(protocol.cohort).map(([name, version]) => {
          const bytes = fs.readFileSync(
            path.join(directory, protocol.assetFilename(name, version)),
          );
          assert.equal(
            protocol.integrity(bytes),
            manifest.packages[name]?.integrity,
          );
          return [name, bytes];
        }),
      );
      /** @param {string} name */
      function archive(name) {
        const bytes = payloads.get(name);
        assert(
          Buffer.isBuffer(bytes),
          `${name}: actual archive bytes required`,
        );
        return bytes;
      }
      // React requires the actual core archive explicitly; its qualifier authenticates
      // it against the reviewed correction, never the registry's uncorrected core.
      await qualifyReactSupport({
        workDirectory,
        toolchain,
        reactArchiveBytes: archive('@tanstack/react-router'),
      });
      await qualifyPeerCorrections({
        workDirectory,
        toolchain,
        payloads: {
          '@rstest/core': archive('@rstest/core'),
          'ioredis-mock': archive('ioredis-mock'),
          '@types/ioredis-mock': archive('@types/ioredis-mock'),
        },
      });
      await qualifyOtel({
        workDirectory: path.join(
          workDirectory,
          `support-otel-packed-${process.pid}-${Date.now()}`,
        ),
        toolchain,
        payloads: new Map([
          ['@effect/opentelemetry', archive('@effect/opentelemetry')],
        ]),
      });
      await qualifyDtsPlugin({
        workDirectory,
        toolchain,
        payload: archive('rsbuild-plugin-dts'),
      });
    },
  };
  validateRecipe({ protocol, recipe });
  return recipe;
}
