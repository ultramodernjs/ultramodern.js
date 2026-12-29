import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

/**
 * @typedef {import('./transport.mjs').Producer} Producer
 * @typedef {import('./transport.mjs').Manifest} Manifest
 * @typedef {import('./transport.mjs').Descriptor} Descriptor
 * @typedef {{integrity:string,request?:string,licenseSha256?:string,sourceArchiveIntegrity?:string}} Upstream
 * @typedef {{upstream:Upstream,patchPath:string,patchSha256:string}} Input
 * @typedef {{producer:Producer,workDirectory:string|undefined}} Work
 * @typedef {{packages:Record<string,Input>,qualifySource:(work:Work)=>unknown,qualifyPacked:(work:Work & {directory:string,manifest:import('./transport.mjs').Manifest})=>unknown}} Recipe
 * @typedef {{packageJson:{name:string, version:string}, files:readonly {path:string,mode:number}[], fileContents:ReadonlyMap<string,Buffer>}} ArchiveInspection
 * @typedef {{protocol:string,repository:string,repositoryId:number,workflow:string,
 * cohort:Readonly<Record<string,string>>,manifestFilename:string,tagPrefix:string,
 * releaseTitle:string,reconstructionPrefix:string,
 * validateUpstream:(value:unknown,name:string,version:string)=>void,
 * verifySourceQualification?:(recipe:Recipe,evidence:unknown)=>Promise<void>|void,
 * inspectNpmTarball?:(bytes:Buffer)=>ArchiveInspection,
 * validateNpmLicense?:(options:{name:string,upstream:Upstream,files:ReadonlyMap<string,Buffer>})=>void}} Policy
 */
/** @param {unknown} bytes @returns {asserts bytes is string|NodeJS.ArrayBufferView} */
function assertHashInput(bytes) {
  assert(typeof bytes === 'string' || ArrayBuffer.isView(bytes));
}
/** @param {unknown} bytes */
export const sha256 = bytes => {
  assertHashInput(bytes);
  return createHash('sha256').update(bytes).digest('hex');
};
/** @param {unknown} bytes */
export const integrity = bytes => {
  assertHashInput(bytes);
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
};
/** @template {string} K
 * @param {unknown} value @param {readonly K[]} keys @param {string} label
 * @returns {asserts value is Record<K, unknown>} */
export function exactKeys(value, keys, label) {
  assert(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    label,
  );
  assert.deepEqual(
    Object.keys(value).sort(),
    [...keys].sort(),
    `${label}: unknown or missing fields`,
  );
}
/** @param {unknown} value */
export function digest(value) {
  assert(typeof value === 'string');
  assert.match(value, /^sha512-[A-Za-z0-9+/]{86}==$/u);
  assert.equal(
    Buffer.from(value.slice(7), 'base64').toString('base64'),
    value.slice(7),
  );
}
/** @param {unknown} value */
export function commit(value) {
  assert(typeof value === 'string');
  assert.match(value, /^[a-f0-9]{40}$/u);
}
/** @param {unknown} value */
export function hash(value) {
  assert(typeof value === 'string');
  assert.match(value, /^[a-f0-9]{64}$/u);
}
/** @param {string} name @param {string} version */
export const assetFilename = (name, version) =>
  `${name.replace(/^@/u, '').replace('/', '-')}-${version}.tgz`;

/** @type {WeakMap<object,Policy>} */
const policies = new WeakMap();
/** @type {WeakMap<object,Readonly<Record<string,unknown>>>} */
const bindings = new WeakMap();
/** @param {Readonly<Record<string,unknown>>} protocol */
export function artifactPolicy(protocol) {
  let bound = bindings.get(protocol);
  if (bound === undefined) {
    const validate = protocol?.['validateManifest'];
    if (typeof validate === 'function') bound = bindings.get(validate);
  }
  assert(bound, 'A trusted internally bound artifact protocol is required');
  // Native ESM namespace wrappers are allowed, but none of their controls may differ.
  for (const key of Object.keys(bound))
    assert.equal(
      protocol[key],
      bound[key],
      `Substituted bound protocol: ${key}`,
    );
  const policy = policies.get(bound);
  assert(policy);
  return policy;
}
/** @template {Policy['cohort']} Cohort
 * @param {Policy & {cohort:Cohort}} input */
export function bindArtifactProtocol(input) {
  const policy = Object.freeze({
    ...input,
    cohort: Object.freeze({ ...input.cohort }),
  });
  const {
    protocol,
    repository,
    repositoryId,
    workflow,
    cohort,
    manifestFilename,
    validateUpstream,
  } = policy;
  assert.equal(typeof validateUpstream, 'function');
  /** @type {(keyof Policy)[]} */
  const hooks = [
    'verifySourceQualification',
    'inspectNpmTarball',
    'validateNpmLicense',
  ];
  for (const key of hooks)
    if (policy[key] !== undefined)
      assert.equal(typeof policy[key], 'function', key);
  /** @type {(keyof Policy)[]} */
  const labels = [
    'protocol',
    'repository',
    'workflow',
    'manifestFilename',
    'tagPrefix',
    'releaseTitle',
    'reconstructionPrefix',
  ];
  for (const key of labels) assert.equal(typeof policy[key], 'string', key);
  assert(Number.isSafeInteger(repositoryId) && repositoryId > 0);
  assert(Object.keys(cohort).length > 0);
  /** @param {{tag:string}} producer @param {string} filename */
  const releaseUrl = (producer, filename) =>
    `https://github.com/${repository}/releases/download/${producer.tag}/${filename}`;
  /** @param {unknown} value @returns {asserts value is Producer} */
  function checkProducer(value) {
    exactKeys(
      value,
      [
        'repository',
        'repositoryId',
        'workflow',
        'source',
        'runId',
        'runAttempt',
        'tag',
      ],
      'producer',
    );
    assert.equal(value.repository, repository);
    assert.equal(value.repositoryId, repositoryId);
    assert.equal(value.workflow, workflow);
    commit(value.source);
    /** @type {('runId'|'runAttempt')[]} */
    const counters = ['runId', 'runAttempt'];
    for (const key of counters) {
      /** @type {unknown} */
      const count = value[key];
      assert(
        typeof count === 'number' && Number.isSafeInteger(count) && count > 0,
        key,
      );
    }
    assert.equal(
      value.tag,
      `${policy.tagPrefix}-${value.source}-${value.runId}-${value.runAttempt}`,
    );
  }
  /** @param {unknown} value */
  function validateProducer(value) {
    checkProducer(value);
    return value;
  }
  /** @param {unknown} packages @param {Producer} producer */
  function validatePackages(packages, producer) {
    exactKeys(packages, Object.keys(cohort), 'complete closed native cohort');
    for (const [name, version] of Object.entries(cohort)) {
      /** @type {unknown} */
      const item = packages[name];
      assert(item);
      exactKeys(
        item,
        ['version', 'request', 'integrity', 'upstream', 'patchSha256'],
        name,
      );
      assert.equal(item.version, version, `${name}: version`);
      assert.equal(
        item.request,
        releaseUrl(producer, assetFilename(name, version)),
        `${name}: canonical request`,
      );
      digest(item.integrity);
      validateUpstream(item.upstream, name, version);
      assert(item.upstream !== null && typeof item.upstream === 'object');
      hash(item.patchSha256);
    }
    return packages;
  }
  /** @param {Record<'protocol'|'producer'|'packages',unknown>} value
   * @returns {asserts value is Manifest} */
  function checkManifestFields(value) {
    assert.equal(value.protocol, protocol);
    checkProducer(value.producer);
    validatePackages(value.packages, value.producer);
  }
  /** @template T @param {T} value */
  function validateManifest(value) {
    exactKeys(value, ['protocol', 'producer', 'packages'], 'native manifest');
    checkManifestFields(value);
    return value;
  }
  /** @param {unknown} value @returns {asserts value is Descriptor} */
  function checkDescriptor(value) {
    exactKeys(
      value,
      ['protocol', 'producer', 'manifest', 'packages'],
      'native descriptor',
    );
    checkManifestFields(value);
    exactKeys(value.manifest, ['request', 'integrity'], 'manifest pin');
    assert.equal(
      value.manifest.request,
      releaseUrl(value.producer, manifestFilename),
    );
    digest(value.manifest.integrity);
  }
  /** @template T @param {T} value */
  function validateDescriptor(value) {
    checkDescriptor(value);
    return value;
  }
  /** @param {Manifest} value */
  function manifestBytes(value) {
    validateManifest(value);
    // Stable object-key ordering, including nested recipe provenance.
    /** @param {unknown} item @returns {item is Record<string,unknown>} */
    const isRecord = item =>
      item !== null && typeof item === 'object' && !Array.isArray(item);
    /** @param {unknown} item @returns {unknown} */
    const canonical = item =>
      Array.isArray(item)
        ? item.map(canonical)
        : isRecord(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map(key => [key, canonical(item[key])]),
            )
          : item;
    return Buffer.from(`${JSON.stringify(canonical(value), null, 2)}\n`);
  }
  /** @template {Manifest} T
   * @param {T} value */
  function descriptorFor(value) {
    return {
      ...value,
      manifest: {
        request: releaseUrl(value.producer, manifestFilename),
        integrity: integrity(manifestBytes(value)),
      },
    };
  }

  const bound = Object.freeze({
    protocol,
    repository,
    repositoryId,
    workflow,
    cohort,
    manifestFilename,
    sha256,
    integrity,
    exactKeys,
    digest,
    commit,
    hash,
    assetFilename,
    releaseUrl,
    validateProducer,
    validateUpstream,
    validatePackages,
    validateManifest,
    validateDescriptor,
    manifestBytes,
    descriptorFor,
  });
  policies.set(bound, policy);
  bindings.set(bound, bound);
  bindings.set(bound.validateManifest, bound);
  return bound;
}
