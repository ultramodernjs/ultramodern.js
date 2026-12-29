import assert from 'node:assert/strict';
import { inspectNpmTarball } from '../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { artifactPolicy } from './protocol.mjs';
import {
  assertRecord,
  releaseBody,
  verifyRef,
  verifyRelease,
  verifySource,
} from './transport.mjs';

/**
 * @typedef {{protocol: import('./transport.mjs').Protocol, descriptor: import('./transport.mjs').Descriptor, payloads:ReadonlyMap<string,Buffer>}} Payloads
 * @typedef {(method:string,route:string,body?:object,options?:{optional?:boolean,bytes?:boolean})=>Promise<unknown>} Writer
 */
/** @param {Payloads} options */
export function verifyPayloads({ protocol, descriptor, payloads }) {
  const policy = artifactPolicy(protocol);
  const inspectArchive = policy.inspectNpmTarball ?? inspectNpmTarball;
  const {
    validateDescriptor,
    manifestFilename,
    assetFilename,
    integrity,
    manifestBytes,
  } = protocol;
  validateDescriptor(descriptor);
  const expected = new Map([[manifestFilename, descriptor.manifest.integrity]]);
  for (const [name, item] of Object.entries(descriptor.packages))
    expected.set(assetFilename(name, item.version), item.integrity);
  assert.deepEqual(
    [...payloads.keys()].sort(),
    [...expected.keys()].sort(),
    'Exact release payload set required',
  );
  for (const [filename, digest] of expected)
    assert.equal(
      integrity(payloads.get(filename)),
      digest,
      `${filename}: payload integrity`,
    );
  assert.deepEqual(
    payloads.get(manifestFilename),
    manifestBytes({
      protocol: descriptor.protocol,
      producer: descriptor.producer,
      packages: descriptor.packages,
    }),
  );
  for (const [name, item] of Object.entries(descriptor.packages)) {
    const archive = payloads.get(assetFilename(name, item.version));
    assert(archive !== undefined, `${name}: missing release payload`);
    const pkg = inspectArchive(archive).packageJson;
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, item.version);
  }
}
/** The only writer. No asset replacement, release deletion, mutable latest, or npm credentials.
 * @param {Payloads & {api:Writer}} options
 */
export async function publishArtifactRelease({
  protocol,
  descriptor,
  payloads,
  api,
}) {
  artifactPolicy(protocol);
  const { repository, sha256 } = protocol;
  verifyPayloads({ protocol, descriptor, payloads });
  await verifySource({
    protocol,
    producer: descriptor.producer,
    readGithub: route => api('GET', route),
    publishing: true,
  });
  const { producer } = descriptor;
  const base = `/repos/${repository}`;
  let initial = await api(
    'GET',
    `${base}/releases/tags/${producer.tag}`,
    undefined,
    { optional: true },
  );
  const ref = await api(
    'GET',
    `${base}/git/ref/tags/${producer.tag}`,
    undefined,
    { optional: true },
  );
  if (ref !== null && ref !== undefined) {
    assert(initial, 'Refuse a pre-existing unauthenticated tag');
    verifyRef(ref, producer);
  }
  if (initial === null || initial === undefined) {
    initial = await api('POST', `${base}/releases`, {
      tag_name: producer.tag,
      target_commitish: producer.source,
      name: producer.tag,
      body: releaseBody({ protocol, descriptor }),
      draft: true,
      prerelease: false,
    });
  }
  assertRecord(initial);
  const draft = initial['draft'] === true;
  let release = verifyRelease({
    protocol,
    release: initial,
    descriptor,
    draft,
    partial: draft,
  });
  assert(release.id !== undefined);
  // Authentication is both metadata and bytes; a body marker alone cannot resume.
  for (const asset of release.assets) {
    const bytes = await api(
      'GET',
      `${base}/releases/assets/${asset.id}`,
      undefined,
      { bytes: true },
    );
    assert.deepEqual(
      bytes,
      payloads.get(asset.name),
      'Existing release asset differs; never clobber',
    );
    assert.equal(asset.digest, `sha256:${sha256(bytes)}`);
  }
  if (!release.draft) {
    assert(ref, 'Published release must have its exact source tag');
    return release;
  }
  for (const [filename, bytes] of payloads) {
    if (release.assets.some(asset => asset.name === filename)) continue;
    const asset = await api(
      'UPLOAD',
      `${base}/releases/${release.id}/assets?name=${encodeURIComponent(filename)}`,
      bytes,
    );
    assertRecord(asset);
    assert(
      typeof asset['id'] === 'number' &&
        Number.isSafeInteger(asset['id']) &&
        asset['id'] > 0,
    );
    assert.equal(asset['name'], filename);
    assert.equal(asset['digest'], `sha256:${sha256(bytes)}`);
    const remote = await api(
      'GET',
      `${base}/releases/assets/${asset['id']}`,
      undefined,
      { bytes: true },
    );
    assert.deepEqual(remote, bytes, 'Uploaded asset readback differs');
  }
  release = verifyRelease({
    protocol,
    release: await api('GET', `${base}/releases/${release.id}`),
    descriptor,
    draft: true,
  });
  assert(release.id !== undefined);
  // Refuse races or unexpected new assets before publishing.
  for (const asset of release.assets) {
    const bytes = await api(
      'GET',
      `${base}/releases/assets/${asset.id}`,
      undefined,
      { bytes: true },
    );
    assert.deepEqual(bytes, payloads.get(asset.name));
    assert.equal(asset.digest, `sha256:${sha256(bytes)}`);
  }
  const published = await api('PATCH', `${base}/releases/${release.id}`, {
    draft: false,
  });
  release = verifyRelease({ protocol, release: published, descriptor });
  const publishedRef = await api('GET', `${base}/git/ref/tags/${producer.tag}`);
  verifyRef(publishedRef, producer);
  return release;
}
