import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  bindArtifactProtocol,
  exactKeys,
  sha256,
} from '../ultramodern-artifacts/protocol.mjs';
import { inspectNpmTarball } from '../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';

// Producer recipes and admitted consumers use the same archive contract, but
// bind it to their own fixed cohort and provenance authority.
/** @param {{cohort:Readonly<Record<string,string>>,inputs:Readonly<Record<string,{upstream:object}>>}} options */
export function bindSupportProtocol({ cohort, inputs }) {
  /** @param {Buffer} bytes */
  function inspectSupportTarball(bytes) {
    // DefinitelyTyped's authenticated archive has a single historical root name.
    // Normalize only that exact root for the unchanged strict npm-layout parser.
    const tar = gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 });
    let changed = false;
    for (let offset = 0; offset + 512 <= tar.length; ) {
      const header = tar.subarray(offset, offset + 512);
      if (header.every(byte => byte === 0)) break;
      const name = header
        .subarray(0, 100)
        .toString('utf8')
        .replace(/\0.*$/s, '');
      const size = parseInt(
        header
          .subarray(124, 136)
          .toString('ascii')
          .replace(/\0.*$/s, '')
          .trim(),
        8,
      );
      assert(Number.isSafeInteger(size) && size >= 0);
      if (name === 'ioredis-mock/' || name.startsWith('ioredis-mock/')) {
        const normalized = 'package/' + name.slice('ioredis-mock/'.length);
        assert(Buffer.byteLength(normalized) <= 100);
        header.fill(0, 0, 100);
        header.write(normalized, 0);
        header.fill(32, 148, 156);
        const checksum = header.reduce((sum, byte) => sum + byte, 0);
        header.write(
          checksum.toString(8).padStart(6, '0') + '\0 ',
          148,
          8,
          'ascii',
        );
        changed = true;
      } else
        assert(
          name === 'package/' || name.startsWith('package/'),
          'unknown support tar root',
        );
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    const inspected = inspectNpmTarball(changed ? gzipSync(tar) : bytes);
    if (changed)
      assert.equal(
        inspected.packageJson.name,
        '@types/ioredis-mock',
        'alternate tar root only belongs to exact DefinitelyTyped package',
      );
    assert(
      Object.hasOwn(cohort, inspected.packageJson.name),
      'unknown support archive package',
    );
    assert.equal(
      inspected.packageJson.version,
      cohort[inspected.packageJson.name],
    );
    return inspected;
  }
  /** @param {unknown} value @param {string} name @param {string} version */
  function validateUpstream(value, name, version) {
    assert(Object.hasOwn(cohort, name));
    assert.equal(version, cohort[name]);
    const input = inputs[name];
    assert(input);
    exactKeys(value, Object.keys(input.upstream), 'fixed support provenance');
    assert.deepEqual(value, input.upstream);
  }
  /** @param {{upstream:import('../ultramodern-artifacts/reconstruct.mjs').Upstream,files:ReadonlyMap<string,Buffer>}} options */
  function validateNpmLicense({ upstream, files }) {
    assert(
      'licensePath' in upstream && typeof upstream.licensePath === 'string',
    );
    assert(files.has(upstream.licensePath));
    assert.equal(
      sha256(files.get(upstream.licensePath)),
      upstream.licenseSha256,
    );
  }
  const protocol = bindArtifactProtocol({
    protocol: 'ultramodern.support-artifacts.v4',
    repository: 'ultramodernjs/ultramodern.js',
    repositoryId: 1151231350,
    workflow: '.github/workflows/support-artifacts.yml',
    cohort,
    manifestFilename: 'support-artifacts.json',
    tagPrefix: 'support-artifacts',
    releaseTitle: 'Support artifacts',
    reconstructionPrefix: 'support-reconstruction-',
    validateUpstream,
    inspectNpmTarball: inspectSupportTarball,
    validateNpmLicense,
  });

  return { protocol, inspectSupportTarball };
}
