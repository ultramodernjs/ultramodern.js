#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inspectNpmTarball } from '../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { readReleaseManifest } from '../ultramodern-publish/lib/source-create-proof/release-manifest.mjs';

import {
  assetFilename,
  cohort,
  sha256,
  validateDescriptor,
} from './native-artifacts/protocol.mjs';
import {
  authenticateDescriptor,
  githubReader,
  readBytes,
} from './native-artifacts/transport.mjs';

/**
 * @typedef {Record<string,string>} Requests
 * @typedef {{dependencies?:Requests,devDependencies?:Requests,optionalDependencies?:Requests,peerDependencies?:Requests,peerDependenciesMeta?:Record<string,{optional?:boolean}>}} Blocks
 * @typedef {Blocks & {name:string,ultramodern:{sourceName:string,nativeArtifacts?:unknown}}} RendererManifest
 * @typedef {{sourceName:string,targetName:string,packageJson:Blocks & {name:string,ultramodern?:unknown}}} Renderer
 * @typedef {import('../ultramodern-artifacts/transport.mjs').Transfer & {readGithub?:import('../ultramodern-artifacts/transport.mjs').Reader}} Transport
 * @typedef {Record<string,{request:string,archivePath:string,integrity:string}>} Inputs
 */
/** @type {Requests} */
const startPackages = {
  '@tanstack/start-storage-context': 'storage',
  '@tanstack/start-client-core': 'client',
  '@tanstack/start-server-core': 'server',
};
const startNames = ['@octanejs/tanstack-start', ...Object.keys(startPackages)];
/** @type {Readonly<Record<string,string[]>>} */
export const nativeStartSharedPeers = Object.freeze({
  '@tanstack/start-storage-context': ['@tanstack/router-core'],
  '@tanstack/start-client-core': [
    '@tanstack/router-core',
    '@tanstack/start-storage-context',
  ],
  '@tanstack/start-server-core': [
    '@tanstack/router-core',
    '@tanstack/start-storage-context',
    '@tanstack/start-client-core',
  ],
});

/** Consumer roots must agree on shared native requests in every direct block.
 * @param {Blocks} manifest */
export function nativeFederationPackageRequests(manifest) {
  for (const name of [...Object.keys(cohort), ...startNames]) {
    const production = manifest.dependencies?.[name];
    const development = manifest.devDependencies?.[name];
    if (production !== undefined && development !== undefined)
      assert.equal(
        production,
        development,
        `Conflicting native request: ${name}`,
      );
    if (startNames.includes(name))
      assert(
        !Object.hasOwn(manifest.optionalDependencies ?? {}, name),
        `Native Start authority cannot be optional: ${name}`,
      );
  }
  return { ...manifest.dependencies, ...manifest.devDependencies };
}

/** Start uses one explicitly declared host authority, never inferred registry peers.
 * @param {Requests} requests */
export function nativeStartArchiveRequests(requests) {
  if (!startNames.some(name => Object.hasOwn(requests, name))) return {};
  return Object.fromEntries(
    ['@tanstack/router-core', ...Object.keys(startPackages)].map(name => {
      const request = requests[name];
      assert(
        typeof request === 'string',
        `Incomplete native Start closure: ${name}`,
      );
      const profile = startPackages[name];
      const prefix =
        profile !== undefined
          ? `ultramodern-start-${profile}`
          : 'ultramodern-router-core';
      const basename = name.slice('@tanstack/'.length);
      assert.match(
        request,
        new RegExp(
          `^https://github\\.com/BleedingDev/router/releases/download/${prefix}-[a-f0-9]{12}/tanstack-${basename}-[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?\\.tgz$`,
          'u',
        ),
        `${name} must select its owning hosted native archive`,
      );
      return [name, request];
    }),
  );
}

/** @param {Blocks & {name:string}} manifest @param {Requests} versions */
export function assertNativeStartPeers(manifest, versions) {
  for (const name of nativeStartSharedPeers[manifest.name] ?? []) {
    assert.equal(
      typeof versions[name],
      'string',
      `Missing shared Start authority: ${name}`,
    );
    assert.equal(
      manifest.peerDependencies?.[name],
      versions[name],
      `${manifest.name} must require the selected exact shared ${name}`,
    );
    assert.notEqual(manifest.peerDependenciesMeta?.[name]?.optional, true);
    assert.equal(manifest.dependencies?.[name], undefined);
    assert.equal(manifest.optionalDependencies?.[name], undefined);
  }
}
/** @param {string} parent @param {string} child */
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

/** Read only the canonical typed descriptor carried by the packed renderer.
 * @param {Renderer} rendererPackage */
function inspectRenderer(rendererPackage) {
  assert.equal(rendererPackage.sourceName, '@modern-js/renderer-octane');
  const manifest = rendererPackage.packageJson;
  assert.equal(manifest.name, rendererPackage.targetName);
  const metadata = manifest.ultramodern;
  const fields =
    typeof metadata === 'object' && metadata !== null ? metadata : {};
  assert.equal(
    'sourceName' in fields ? fields.sourceName : undefined,
    rendererPackage.sourceName,
  );
  nativeFederationPackageRequests(manifest);
  /** @type {import('../ultramodern-artifacts/transport.mjs').Descriptor} */
  const descriptor = validateDescriptor(
    'nativeArtifacts' in fields ? fields.nativeArtifacts : undefined,
  );
  const { packages } = descriptor;
  /** @type {(keyof Omit<Blocks,'peerDependenciesMeta'>)[]} */
  const blocks = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ];
  for (const name of startNames)
    assert(
      !blocks.some(block => Object.hasOwn(manifest[block] ?? {}, name)),
      'Typed native producer v1 does not qualify a Start closure',
    );
  const artifacts = Object.fromEntries(
    Object.entries(packages).map(([name, artifact]) => {
      assert(
        !Object.hasOwn(manifest.dependencies ?? {}, name),
        `${name}: native renderer must not ship an archive implementation dependency`,
      );
      assert(
        !Object.hasOwn(manifest.optionalDependencies ?? {}, name),
        `${name}: native authority cannot be an optional dependency`,
      );
      if (Object.hasOwn(manifest.devDependencies ?? {}, name))
        assert.equal(
          manifest.devDependencies?.[name],
          artifact.request,
          `${name} differs from its packed renderer devDependencies request`,
        );
      assert.equal(
        manifest.peerDependencies?.[name],
        artifact.version,
        `${name} differs from its packed renderer peer`,
      );
      if (name === '@tanstack/router-core')
        assert.notEqual(
          manifest.peerDependenciesMeta?.[name]?.optional,
          true,
          'Native shared core peer must be required',
        );
      return [
        name,
        { ...artifact, filename: assetFilename(name, artifact.version) },
      ];
    }),
  );
  return { descriptor, artifacts };
}

/** @param {Renderer} rendererPackage */
export function nativeFederationArtifacts(rendererPackage) {
  return inspectRenderer(rendererPackage).artifacts;
}

/** Stage exact expected bytes inside this invocation's existing owned workspace.
 * @param {Transport & {rendererPackage:Renderer,directory:string}} options */
export async function stageNativeFederationInputs({
  rendererPackage,
  directory,
  signal,
  fetchArtifact = fetch,
  readGithub = githubReader({ token: process.env['GH_TOKEN'], signal }),
}) {
  const { descriptor, artifacts } = inspectRenderer(rendererPackage);
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(
    ownedTempDir,
    'Stage native inputs through the current owned operation',
  );
  const ownerRoot = fs.realpathSync(ownedTempDir);
  assert(path.isAbsolute(directory) && path.resolve(directory) === directory);
  assert.equal(
    fs.realpathSync(path.dirname(directory)),
    path.dirname(directory),
  );
  assert(
    inside(ownerRoot, directory),
    'Native inputs must belong to the current owned operation',
  );
  signal?.throwIfAborted();
  fs.mkdirSync(directory);
  try {
    const release = await authenticateDescriptor(descriptor, {
      readGithub,
      fetchArtifact,
      signal,
    });
    /** @type {Inputs} */
    const inputs = {};
    for (const [name, artifact] of Object.entries(artifacts)) {
      signal?.throwIfAborted();
      const bytes = await readBytes(artifact.request, {
        fetchArtifact,
        signal,
      });
      assert.equal(
        release.assets.find(asset => asset.name === artifact.filename)?.digest,
        `sha256:${sha256(bytes)}`,
        `${name} GitHub asset digest mismatch`,
      );
      assert.equal(
        `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        artifact.integrity,
        `${name} native archive integrity mismatch`,
      );
      const packed = inspectNpmTarball(bytes);
      assert.equal(
        packed.packageJson.name,
        name,
        'Native archive has another package identity',
      );
      assert.equal(
        packed.packageJson.version,
        artifact.version,
        'Native archive has another package version',
      );
      if (name === '@octanejs/tanstack-router') {
        const core = artifacts['@tanstack/router-core'];
        assert(core);
        assert.equal(
          packed.packageJson.peerDependencies?.['@tanstack/router-core'],
          core.version,
          'Native router must require the selected exact shared core',
        );
      }
      signal?.throwIfAborted();
      const archivePath = path.join(directory, artifact.filename);
      fs.writeFileSync(archivePath, bytes, { flag: 'wx' });
      inputs[name] = {
        request: artifact.request,
        archivePath,
        integrity: artifact.integrity,
      };
    }
    const filename = path.join(directory, 'native-inputs.json');
    fs.writeFileSync(filename, `${JSON.stringify(inputs, null, 2)}\n`, {
      flag: 'wx',
    });
    return filename;
  } catch (error) {
    try {
      fs.rmSync(directory, { recursive: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Native staging failed and could not retire its own output',
      );
    }
    throw error;
  }
}

if (
  process.argv[1] !== undefined &&
  process.argv[1].length > 0 &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { values } = parseArgs({
    options: { manifest: { type: 'string' }, out: { type: 'string' } },
  });
  assert(values.manifest && values.out, 'Pass --manifest and --out');
  const release = readReleaseManifest({ manifestPath: values.manifest });
  const rendererPackage = release.packages.find(
    item => item.sourceName === '@modern-js/renderer-octane',
  );
  assert(rendererPackage, 'Release cohort is missing its Octane renderer');
  const cancellation = new AbortController();
  /** @type {[string,()=>void][]} */
  const interrupts = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(event => [
    event,
    () => cancellation.abort(new Error(`Interrupted: ${event}`)),
  ]);
  for (const [event, handler] of interrupts) process.once(event, handler);
  try {
    console.log(
      await stageNativeFederationInputs({
        rendererPackage,
        directory: path.resolve(values.out),
        signal: cancellation.signal,
      }),
    );
  } finally {
    for (const [event, handler] of interrupts)
      process.removeListener(event, handler);
  }
}
