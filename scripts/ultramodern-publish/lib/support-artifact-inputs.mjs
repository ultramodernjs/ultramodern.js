import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { exactKeys } from '../../ultramodern-artifacts/protocol.mjs';
import { reconstructPackage } from '../../ultramodern-artifacts/reconstruct.mjs';
import {
  assertRecord,
  readBytes,
} from '../../ultramodern-artifacts/transport.mjs';
import {
  admittedSupportPackages,
  authenticateDescriptor,
  inputs,
  inspectSupportTarball,
  isNativeRegistryRequest,
  supportProtocol as protocol,
} from '../../ultramodern-support-artifacts/admitted-cohort.mjs';
import { inspectNpmTarball } from './prepare-bleedingdev-packages/release-artifacts.mjs';

/**
 * @typedef {import('../../ultramodern-artifacts/transport.mjs').Descriptor} Descriptor
 * @typedef {import('../../ultramodern-artifacts/transport.mjs').Transfer & {readGithub?:import('../../ultramodern-artifacts/transport.mjs').Reader|undefined}} Transport
 * @typedef {{role:'root-direct'|'framework-peer',bytes:Buffer,supportPackages:string[]}} Owner
 * @typedef {Readonly<{descriptor:Descriptor}>} Authority
 * @typedef {'dependencies'|'devDependencies'|'optionalDependencies'|'peerDependencies'} Block
 * @typedef {Partial<Record<Block, Record<string,string>>> & {
 *   name?: string, version?: string, exports?: unknown,
 *   peerDependenciesMeta?: Record<string,{optional?: boolean}>,
 *   ultramodern?: {sourceName?: string, supportArtifacts?: unknown}
 * }} Manifest
 */
/** @type {WeakMap<Authority,import('../../ultramodern-artifacts/transport.mjs').Release>} */
const authenticated = new WeakMap();
/** @type {Block[]} */
const blocks = ['dependencies', 'devDependencies', 'optionalDependencies'];
/** @template T @param {T} value @returns {T} */
function freeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
/** @param {unknown} value @returns {asserts value is Descriptor} */
export function assertSupportDescriptor(value) {
  protocol.validateDescriptor(value);
}
/** @param {unknown} value */
function reviewedDescriptor(value) {
  assertSupportDescriptor(value);
  for (const name of Object.keys(protocol.cohort)) {
    /** @type {import('../../ultramodern-artifacts/transport.mjs').Package|undefined} */
    const artifact = value.packages[name];
    const input = inputs[name];
    assert(artifact !== undefined && input !== undefined);
    assert.equal(
      artifact.patchSha256,
      input.patchSha256,
      `${name}: unreviewed support patch`,
    );
  }
  return freeze(structuredClone(value));
}

/** Authenticate a typed support envelope. This does not admit archive bytes.
 * @param {Transport & {descriptor:unknown}} options */
export async function authSupportDescriptor({
  descriptor,
  readGithub,
  fetchArtifact = fetch,
  signal,
}) {
  signal?.throwIfAborted();
  const snapshot = reviewedDescriptor(descriptor);
  const release = await authenticateDescriptor({
    descriptor: snapshot,
    readGithub,
    fetchArtifact,
    signal,
  });
  signal?.throwIfAborted();
  const authority = Object.freeze({ descriptor: snapshot });
  authenticated.set(authority, freeze(structuredClone(release)));
  return authority;
}

/**
 * @param {import('../../ultramodern-artifacts/transport.mjs').Transfer & {authority:Authority,owningPackages?:Owner[]|undefined}} options
 * owningPackages entries are {role, bytes: Buffer, supportPackages: string[]}.
 * role is mandatory: 'framework-peer' or 'root-direct'; it is never inferred.
 * bytes is the actual packed archive, never a caller's manifest projection.
 * root-direct requires ultramodern.supportArtifacts and exact URL dependency/dev
 * authority. Every owner commits to the exact descriptor. framework-peer forbids
 * support dependencies/optionalDependencies and requires exact peers. Only Effect's
 * feature-conditional integration may be optional, with a validated direct host.
 * A framework's dev-only edge may select the exact version or URL:
 * devDependencies do not install as transitive implementation dependencies.
 * Reconstruction uses only the support module's reviewed policy, never caller pins.
 * Invoke inside owned-temp-dir; this function retires only its own scratch child.
 */
export async function verifyPackedSupportInputs({
  authority,
  owningPackages = [],
  fetchArtifact = fetch,
  signal,
}) {
  const release = authenticated.get(authority);
  assert(release, 'Authenticated support authority required');
  const { descriptor } = authority;
  assert(Array.isArray(owningPackages), 'Packed owners must be an array');
  /** @type {Set<string>} */
  const directPackages = new Set();
  /** @type {Set<string>} */
  const optionalEffectPeers = new Set();
  /** @type {Set<string>} */
  const frameworkPeers = new Set();
  for (const owner of owningPackages) {
    exactKeys(
      owner,
      ['role', 'bytes', 'supportPackages'],
      'packed owner',
    );
    assert(
      owner.role === 'framework-peer' || owner.role === 'root-direct',
      'Packed support input requires an explicit framework-peer or root-direct role',
    );
    assert(Buffer.isBuffer(owner.bytes), 'Packed owner archive bytes required');
    assert(
      Array.isArray(owner.supportPackages) && owner.supportPackages.length > 0,
    );
    assert.equal(
      new Set(owner.supportPackages).size,
      owner.supportPackages.length,
    );
    const manifest = inspectNpmTarball(owner.bytes).packageJson;
    const metadata = manifest['ultramodern'];
    assertRecord(metadata);
    const dev = manifest['devDependencies'];
    if (dev !== undefined) assertRecord(dev);
    const peers = manifest['peerDependenciesMeta'];
    if (peers !== undefined) assertRecord(peers);
    assert.deepEqual(
      metadata['supportArtifacts'],
      descriptor,
      'Packed owner must commit to the exact support descriptor',
    );
    for (const name of owner.supportPackages) {
      assert(
        Object.hasOwn(protocol.cohort, name),
        'Unknown owned support package',
      );
      assert(
        !Object.hasOwn(manifest.optionalDependencies ?? {}, name),
        `${name}: support authority cannot be an optional dependency`,
      );
      /** @type {import('../../ultramodern-artifacts/transport.mjs').Package|undefined} */
      const artifact = descriptor.packages[name];
      assert(artifact !== undefined);
      if (owner.role === 'framework-peer') {
        assert(
          !Object.hasOwn(manifest.dependencies ?? {}, name),
          `${name}: framework peer must not ship a support implementation dependency`,
        );
        /** @type {unknown} */
        const development = dev?.[name];
        if (development !== undefined)
          assert(
            development === protocol.cohort[name] ||
              development === artifact.request,
            `${name}: framework development input must select exact support authority`,
          );
      } else {
        /** @type {[string, Record<string,unknown>|undefined][]} */
        const declarations = Object.entries({
          dependencies: manifest.dependencies,
          devDependencies: dev,
        }).filter(([, requests]) => Object.hasOwn(requests ?? {}, name));
        assert(
          declarations.length,
          `${name}: missing packed root direct request`,
        );
        for (const [block, requests] of declarations)
          assert.equal(
            requests?.[name],
            artifact.request,
            `${name}: packed root ${block} differs from support request`,
          );
        directPackages.add(name);
      }
      if (
        (owner.role === 'framework-peer' &&
          (!Object.hasOwn(dev ?? {}, name) ||
            Object.hasOwn(manifest.peerDependencies ?? {}, name))) ||
        Object.hasOwn(manifest.peerDependencies ?? {}, name) ||
        Object.hasOwn(peers ?? {}, name)
      ) {
        if (owner.role === 'framework-peer') frameworkPeers.add(name);
        assert.equal(
          manifest.peerDependencies?.[name],
          protocol.cohort[name],
          `${name}: packed owner must require exact support peer`,
        );
        const peer = peers?.[name];
        if (peer !== undefined) assertRecord(peer);
        if (peer?.['optional'] === true) {
          assert(
            owner.role === 'framework-peer' && name === '@effect/opentelemetry',
            `${name}: only Effect integration may declare an optional support peer`,
          );
          optionalEffectPeers.add(name);
        }
      }
    }
    for (const name of Object.keys(protocol.cohort))
      if (
        !isNativeRegistryRequest(manifest, name) &&
        [...blocks, 'peerDependencies', 'peerDependenciesMeta'].some(block =>
          Object.hasOwn(manifest[block] ?? {}, name),
        )
      )
        assert(
          owner.supportPackages.includes(name),
          `${name}: undeclared owner edge`,
        );
  }
  for (const name of optionalEffectPeers)
    assert(
      directPackages.has(name),
      'Selected Effect integration requires a validated direct host request',
    );
  if (owningPackages.some(owner => owner.role === 'root-direct'))
    for (const name of frameworkPeers)
      assert(
        directPackages.has(name),
        `${name}: framework peer requires a selected direct host`,
      );
  const selected = owningPackages.some(owner => owner.role === 'root-direct')
    ? directPackages
    : new Set(owningPackages.flatMap(owner => owner.supportPackages));
  assert(selected.size, 'Selected packed support owners required');
  signal?.throwIfAborted();
  assert(
    process.env['OWNED_TEMP_DIR'],
    'Verify support inputs through owned-temp-dir',
  );
  const scratch = fs.mkdtempSync(
    path.join(
      fs.realpathSync(process.env['OWNED_TEMP_DIR']),
      'support-consumer-',
    ),
  );
  try {
    const packages = admittedSupportPackages();
    /** @type {Record<string,import('../../ultramodern-artifacts/transport.mjs').Package & {filename:string}>} */
    const pins = {};
    for (const name of selected) {
      /** @type {import('../../ultramodern-artifacts/transport.mjs').Package|undefined} */
      const artifact = descriptor.packages[name];
      const input = packages[name];
      assert(input !== undefined && artifact !== undefined);
      const canonicalBytes = await reconstructPackage({
        protocol,
        name,
        input,
        directory: scratch,
        fetchArtifact,
        signal,
      });
      const version = protocol.cohort[name];
      assert(version !== undefined, `${name}: missing support version`);
      const canonical = {
        version,
        request: protocol.releaseUrl(
          descriptor.producer,
          protocol.assetFilename(name, version),
        ),
        upstream: input.upstream,
        patchSha256: input.patchSha256,
      };
      // Compressed bytes have their own authenticated identity; only tar bytes
      // are canonical across Node/zlib providers.
      const { integrity: _integrity, ...identity } = artifact;
      assert.deepEqual(
        identity,
        canonical,
        'Support descriptor differs from canonical corrected archive authority',
      );
      signal?.throwIfAborted();
      const bytes = await readBytes(artifact.request, {
        fetchArtifact,
        signal,
      });
      const filename = protocol.assetFilename(name, artifact.version);
      assert.equal(
        protocol.integrity(bytes),
        artifact.integrity,
        `${name}: support archive SHA512 mismatch`,
      );
      assert.equal(
        release.assets.find(asset => asset.name === filename)?.digest,
        `sha256:${protocol.sha256(bytes)}`,
        `${name}: GitHub asset digest mismatch`,
      );
      assert(
        gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 }).equals(
          gunzipSync(canonicalBytes, { maxOutputLength: 128 * 1024 * 1024 }),
        ),
        `${name}: canonical corrected archive authority: tar bytes mismatch`,
      );
      const packed = inspectSupportTarball(bytes);
      assert.equal(
        packed.packageJson.name,
        name,
        'Support archive identity mismatch',
      );
      assert.equal(
        packed.packageJson.version,
        artifact.version,
        'Support archive version mismatch',
      );
      pins[name] = { ...artifact, filename };
    }
    signal?.throwIfAborted();
    return freeze(pins);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Full admission: authentication alone never returns validated consumer pins.
 * @param {Transport & {descriptor:unknown,owningPackages?:Owner[]}} options */
export async function verifySupportInputs({
  descriptor,
  owningPackages,
  readGithub,
  fetchArtifact = fetch,
  signal,
}) {
  const authority = await authSupportDescriptor({
    descriptor,
    readGithub,
    fetchArtifact,
    signal,
  });
  return verifyPackedSupportInputs({
    authority,
    owningPackages,
    fetchArtifact,
    signal,
  });
}
