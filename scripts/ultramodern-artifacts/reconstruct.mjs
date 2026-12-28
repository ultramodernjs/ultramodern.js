import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  inspectNpmTarball,
  readNpmTarballFile,
} from '../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { artifactPolicy } from './protocol.mjs';
import { assertRecord, readBytes } from './transport.mjs';

/**
 * @typedef {import('./transport.mjs').Protocol} Protocol
 * @typedef {import('./transport.mjs').Producer} Producer
 * @typedef {{integrity:string,request?:string,licenseSha256?:string,sourceArchiveIntegrity?:string}} Upstream
 * @typedef {{upstream:Upstream,patchPath:string,patchSha256:string}} Input
 * @typedef {{producer:Producer,workDirectory:string|undefined}} Work
 * @typedef {{packages:Record<string,Input>,qualifySource:(work:Work)=>unknown,qualifyPacked:(work:Work & {directory:string,manifest:import('./transport.mjs').Manifest})=>unknown}} Recipe
 * @typedef {Map<string,{mode:number,bytes:Buffer}>} Files
 */

// Deterministic npm tar layout: no host paths, timestamps, owners or gzip time.
/**
 * @param {ReadonlyMap<string,{mode:number,bytes:Uint8Array}>} files
 */
export function packFiles(files) {
  const chunks = [];
  for (const [relative, { bytes, mode }] of [...files].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const filename = `package/${relative}`;
    assert(!filename.includes('..') && !filename.includes('\\'));
    const header = Buffer.alloc(512);
    let name = filename;
    let prefix = '';
    if (Buffer.byteLength(name) > 100) {
      const split = name.lastIndexOf('/');
      prefix = name.slice(0, split);
      name = name.slice(split + 1);
    }
    assert(
      Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155,
      `Tar path too long: ${filename}`,
    );
    header.write(name);
    /**
     * @param {number} offset
     * @param {number} length
     * @param {number} number
     */
    const octal = (offset, length, number) =>
      header.write(
        `${number.toString(8).padStart(length - 1, '0')}\0`,
        offset,
        length,
        'ascii',
      );
    octal(100, 8, mode & 0o777);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, bytes.length);
    octal(136, 12, 0);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.write(prefix, 345);
    header.write(
      `${header
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, '0')}\0 `,
      148,
      8,
      'ascii',
    );
    chunks.push(
      header,
      bytes,
      Buffer.alloc((512 - (bytes.length % 512)) % 512),
    );
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}
/**
 * @param {{protocol:Protocol,recipe:unknown}} options
 */
export function validateRecipe({ protocol, recipe }) {
  artifactPolicy(protocol);
  const { exactKeys, cohort, validateUpstream, hash } = protocol;
  exactKeys(recipe, ['packages', 'qualifySource', 'qualifyPacked'], 'recipe');
  assertRecord(recipe);
  const packages = recipe['packages'];
  exactKeys(packages, Object.keys(cohort), 'recipe cohort');
  assertRecord(packages);
  assert.equal(
    typeof recipe['qualifySource'],
    'function',
    'Owning source qualification required',
  );
  assert.equal(
    typeof recipe['qualifyPacked'],
    'function',
    'Actual packed behavior qualification required',
  );
  for (const [name, version] of Object.entries(cohort)) {
    /** @type {unknown} */
    const item = packages[name];
    assertRecord(item);
    exactKeys(item, ['upstream', 'patchPath', 'patchSha256'], name);
    validateUpstream(item['upstream'], name, version);
    assert.equal(typeof item['patchPath'], 'string');
    hash(item['patchSha256']);
  }
}
/**
 * @param {{protocol:Protocol,recipe:Recipe,evidence:unknown}} options
 */
export function verifySourceQualification({ protocol, recipe, evidence }) {
  const policy = artifactPolicy(protocol);
  const { exactKeys, cohort, integrity, sha256 } = protocol;
  exactKeys(evidence, Object.keys(cohort), 'source qualification cohort');
  if (typeof policy.verifySourceQualification === 'function')
    return policy.verifySourceQualification(recipe, evidence);
  assertRecord(evidence);
  for (const [name, item] of Object.entries(recipe.packages)) {
    /** @type {unknown} */
    const proof = evidence[name];
    assertRecord(proof);
    exactKeys(
      proof,
      ['sourceArchiveBytes', 'builtPatchBytes', 'licenseBytes'],
      'owning source qualification bytes',
    );
    for (const bytes of Object.values(proof))
      assert(Buffer.isBuffer(bytes), 'Qualification must return actual bytes');
    assert.equal(
      integrity(proof['sourceArchiveBytes']),
      item.upstream.sourceArchiveIntegrity,
      `${name}: actual source archive digest`,
    );
    assert.equal(
      sha256(proof['builtPatchBytes']),
      item.patchSha256,
      `${name}: actual built npm-layout patch digest`,
    );
    assert.equal(
      sha256(proof['licenseBytes']),
      item.upstream.licenseSha256,
      `${name}: source/npm license coherence`,
    );
  }
}
/**
 * @param {Buffer} patch
 * @param {string} directory
 */
export function applyExactPatch(patch, directory) {
  const text = patch.toString('utf8');
  assert.equal(Buffer.from(text).equals(patch), true, 'Patch must be UTF-8');
  const lines = text.split('\n');
  const updates = new Map();
  /**
   * @param {string} filename
   */
  const safe = filename => {
    if (filename === '/dev/null') return null;
    assert.match(
      filename,
      /^[ab]\/[A-Za-z0-9_@./-]+$/u,
      'Unsafe patch filename',
    );
    const parts = filename.split('/').slice(1);
    assert(
      parts.every(
        part => part.length > 0 && !['..', '.', '.git'].includes(part),
      ),
      'Unsafe patch traversal',
    );
    return parts.join('/');
  };
  let hunks = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    assert(line !== undefined);
    assert(
      !/^(?:GIT binary patch|Binary files|old mode|new mode|rename |copy )/u.test(
        line,
      ),
      'Unsupported patch operation',
    );
    if (line.startsWith('new file mode'))
      assert.equal(line, 'new file mode 100644');
    if (!line.startsWith('--- ')) continue;
    const before = safe(line.slice(4).split('\t')[0] ?? '');
    const paired = lines[++i];
    assert(
      paired !== undefined && paired.startsWith('+++ '),
      'Missing paired patch header',
    );
    const after = safe(paired.slice(4).split('\t')[0] ?? '');

    assert(
      before === null || after === null || before === after,
      'Patch must not rename files',
    );
    const file = before ?? after;
    assert(file !== null);
    assert(!updates.has(file), 'Repeated patch file');
    const absolute = path.join(directory, file);
    const original = before !== null ? fs.readFileSync(absolute, 'utf8') : '';
    if (before === null)
      assert(!fs.existsSync(absolute), 'New patch file already exists');
    const source = original.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
    const result = [];
    let cursor = 0;
    let count = 0;
    while (lines[i + 1]?.startsWith('@@ ') === true) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(
        lines[++i] ?? '',
      );
      assert(match, 'Malformed hunk');
      const oldCount = Number(match[2] ?? 1);
      const newCount = Number(match[4] ?? 1);
      const start = Number(match[1]) - (oldCount > 0 ? 1 : 0);
      assert(start >= cursor && start <= source.length, 'Patch hunk position');
      result.push(...source.slice(cursor, start));
      assert.equal(
        result.length,
        Number(match[3]) - (newCount > 0 ? 1 : 0),
        'Patch new hunk position',
      );
      const old = [];
      const next = [];
      while (old.length < oldCount || next.length < newCount) {
        const content = lines[++i];
        assert(
          content !== undefined && [' ', '-', '+'].includes(content.charAt(0)),
          'Malformed hunk body',
        );
        const value = `${content.slice(1)}\n`;
        if (content[0] !== '+') old.push(value);
        if (content[0] !== '-') next.push(value);
        if (lines[i + 1] === '\\ No newline at end of file') {
          i++;
          if (content[0] !== '+') old[old.length - 1] = content.slice(1);
          if (content[0] !== '-') next[next.length - 1] = content.slice(1);
        }
      }
      assert.equal(old.length, oldCount);
      assert.equal(next.length, newCount);
      assert.deepEqual(
        source.slice(start, start + oldCount),
        old,
        'Non-exact patch context (no offset/fuzz allowed)',
      );
      result.push(...next);
      cursor = start + oldCount;
      count++;
    }
    assert(count > 0, 'Missing npm-layout patch hunks');
    result.push(...source.slice(cursor));
    if (after === null)
      assert.equal(result.join(''), '', 'Deleted file retains bytes');
    updates.set(file, after !== null ? result.join('') : null);
    hunks += count;
  }
  assert(hunks > 0, 'Missing npm-layout patch hunks');
  for (const [file, content] of updates) {
    const absolute = path.join(directory, file);
    if (content === null) fs.unlinkSync(absolute);
    else {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
    }
  }
}
/**
 * @param {string} directory
 * @param {string} [relative]
 * @param {Files} [result]
 */
function collect(directory, relative = '', result = new Map()) {
  for (const entry of fs.readdirSync(path.join(directory, relative), {
    withFileTypes: true,
  })) {
    const file = path.posix.join(relative, entry.name);
    assert(!entry.isSymbolicLink(), 'Symlink in reconstructed archive');
    if (entry.isDirectory()) collect(directory, file, result);
    else {
      assert(entry.isFile(), 'Non-file in reconstructed archive');
      const absolute = path.join(directory, file);
      result.set(file, {
        bytes: fs.readFileSync(absolute),
        mode: fs.statSync(absolute).mode,
      });
    }
  }
  return result;
}
/**
 * @param {import('./transport.mjs').Transfer & {protocol:Protocol,name:string,input:Input|undefined,directory:string}} options
 */
export async function reconstructPackage({
  protocol,
  name,
  input: item,
  directory,
  fetchArtifact = fetch,
  signal,
}) {
  const policy = artifactPolicy(protocol);
  const { sha256, integrity } = protocol;
  assert(item !== undefined, `Missing recipe input: ${name}`);
  const version = protocol.cohort[name];
  const inspectArchive = policy.inspectNpmTarball ?? inspectNpmTarball;
  /** @type {(options:{name:string,upstream:Upstream,files:ReadonlyMap<string,Buffer>})=>void} */
  const validateLicense =
    policy.validateNpmLicense ??
    (({ name, upstream, files }) =>
      assert.equal(
        sha256(files.get('LICENSE')),
        upstream.licenseSha256,
        `${name}: upstream license`,
      ));
  const patch = fs.readFileSync(item.patchPath);
  assert.equal(
    sha256(patch),
    item.patchSha256,
    `${name}: canonical patch digest`,
  );
  assert(typeof item.upstream.request === 'string');
  const bytes = await readBytes(item.upstream.request, {
    fetchArtifact,
    signal,
  });
  assert.equal(
    integrity(bytes),
    item.upstream.integrity,
    `${name}: upstream npm integrity`,
  );
  const original = inspectArchive(bytes);
  assert.equal(original.packageJson.name, name);
  assert.equal(original.packageJson.version, version);
  validateLicense({
    name,
    upstream: item.upstream,
    files: original.fileContents,
  });
  const unpacked = path.join(directory, name.replaceAll('/', '__'));
  fs.mkdirSync(unpacked);
  try {
    for (const file of original.files) {
      const absolute = path.join(unpacked, file.path);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, readNpmTarballFile(original, file.path), {
        flag: 'wx',
        mode: file.mode & 0o777,
      });
    }
    applyExactPatch(patch, unpacked);
    const corrected = collect(unpacked);
    validateLicense({
      name,
      upstream: item.upstream,
      files: new Map(
        [...corrected].map(([file, value]) => [file, value.bytes]),
      ),
    });
    const archive = packFiles(corrected);
    const packed = inspectArchive(archive);
    assert.equal(packed.packageJson.name, name);
    assert.equal(packed.packageJson.version, version);
    return archive;
  } finally {
    fs.rmSync(unpacked, { recursive: true, force: true });
  }
}
/**
 * @param {import('./transport.mjs').Transfer & {protocol:Protocol,recipe:Recipe,producer:Producer,directory:string}} options
 */
export async function reconstructArtifact({
  protocol,
  recipe,
  producer,
  directory,
  fetchArtifact = fetch,
  signal,
}) {
  const {
    cohort,
    integrity,
    validateProducer,
    assetFilename,
    releaseUrl,
    manifestBytes,
    manifestFilename,
  } = protocol;
  validateRecipe({ protocol, recipe });
  validateProducer(producer);
  fs.mkdirSync(directory);
  /** @type {Record<string,import('./transport.mjs').Package>} */
  const packages = {};
  for (const [name, version] of Object.entries(cohort)) {
    const item = recipe.packages[name];
    assert(item !== undefined && typeof version === 'string');
    const archive = await reconstructPackage({
      protocol,
      name,
      input: item,
      directory,
      fetchArtifact,
      signal,
    });
    fs.writeFileSync(
      path.join(directory, assetFilename(name, version)),
      archive,
      { flag: 'wx' },
    );
    packages[name] = {
      version,
      request: releaseUrl(producer, assetFilename(name, version)),
      integrity: integrity(archive),
      upstream: item.upstream,
      patchSha256: item.patchSha256,
    };
  }
  const manifest = { protocol: protocol.protocol, producer, packages };
  fs.writeFileSync(
    path.join(directory, manifestFilename),
    manifestBytes(manifest),
    { flag: 'wx' },
  );
  return manifest;
}
