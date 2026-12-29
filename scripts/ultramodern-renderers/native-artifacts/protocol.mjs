import assert from 'node:assert/strict';
import {
  bindArtifactProtocol,
  commit,
  digest,
  exactKeys,
  hash,
} from '../../ultramodern-artifacts/protocol.mjs';
import { assertRecord } from '../../ultramodern-artifacts/transport.mjs';

/** @param {unknown} value @param {string} name @param {string} version */
function validateUpstream(value, name, version) {
  assertRecord(value);
  exactKeys(
    value,
    [
      'request',
      'integrity',
      'repository',
      'commit',
      'sourceArchiveIntegrity',
      'licenseSha256',
    ],
    'upstream',
  );
  const {
    request,
    integrity: upstreamIntegrity,
    repository: upstreamRepository,
    commit: upstreamCommit,
    sourceArchiveIntegrity,
    licenseSha256,
  } = value;
  assert.equal(
    request,
    `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
  );
  digest(upstreamIntegrity);
  assert(typeof upstreamRepository === 'string');
  assert.match(upstreamRepository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
  commit(upstreamCommit);
  digest(sourceArchiveIntegrity);
  hash(licenseSha256);
}

const nativePolicy = Object.freeze({
  protocol: 'ultramodern.native-artifacts.v1',
  repository: 'ultramodernjs/ultramodern.js',
  repositoryId: 1151231350,
  workflow: '.github/workflows/native-renderer-artifacts.yml',
  cohort: Object.freeze({
    octane: '0.20.0',
    '@octanejs/tanstack-router': '0.3.6',
    '@octanejs/rspack-plugin': '0.2.12',
    '@tanstack/router-core': '1.171.39',
  }),
  manifestFilename: 'native-artifacts.json',
  tagPrefix: 'native-renderers',
  releaseTitle: 'Native renderer artifacts',
  reconstructionPrefix: 'native-reconstruction-',
  validateUpstream,
});

export const {
  protocol,
  repository,
  repositoryId,
  workflow,
  cohort,
  manifestFilename,
  sha256,
  integrity,
  assetFilename,
  releaseUrl,
  validateProducer,
  validatePackages,
  validateManifest,
  validateDescriptor,
  manifestBytes,
  descriptorFor,
} = bindArtifactProtocol(nativePolicy);
export { commit, digest, exactKeys, hash, validateUpstream };
