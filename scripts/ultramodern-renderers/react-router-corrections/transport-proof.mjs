import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  packArchive,
  readArchive,
} from '../../ultramodern-dependencies/test-peer-corrections/archive.mjs';
import { verifyPayload } from './correction.mjs';
import { localQualificationOptions, qualifyReactRouter } from './qualify.mjs';

const options = localQualificationOptions('react-router-transport');
const source = await qualifyReactRouter(options);
assert(source.correctionRequired && source.artifacts[0]);
const original = source.artifacts[0].archiveBytes;
const transported = gzipSync(gunzipSync(original), { level: 1 });
assert(!transported.equals(original));
const core = gzipSync(gunzipSync(source.coreBytes), { level: 1 });
const packed = await qualifyReactRouter({
  ...options,
  payloads: {
    '@tanstack/react-router': transported,
    '@tanstack/router-core': core,
  },
});
assert(packed.correctionRequired && packed.artifacts[0]);
assert(packed.gates.actualTransportedPayloads);
assert(packed.artifacts[0].archiveBytes.equals(transported));
assert(packed.coreBytes.equals(core));
/** @type {[string, Buffer][]} */
const payloadCases = [
  ['dist/esm/index.js', transported],
  ['dist/esm/router.js', core],
];
for (const [file, payload] of payloadCases) {
  const files = readArchive(payload);
  assert(files.has(file));
  files.set(file, Buffer.from('throw new Error("modified actual payload")'));
  assert.throws(
    () => verifyPayload(packArchive(files), payload),
    /payload changed/,
  );
}
console.log(
  'ACTUAL_TRANSPORT_PROOF_PASS',
  JSON.stringify({
    gates: packed.gates,
    patchSha256: packed.artifacts[0].patchSha256,
    licenseSha256: packed.artifacts[0].licenseSha256,
    sourceIntegrity: packed.artifacts[0].source.archiveIntegrity,
  }),
);
