import fs from 'node:fs';
import path from 'node:path';
import {
  assertRegistryDistMatches,
  assertRegistryTarballBytes,
  mapWithConcurrency,
  resolveRegistryPackageDist,
} from '../../ultramodern-publish/lib/prepare-bleedingdev-packages/registry-read.mjs';
import { runAsync } from './process.mjs';

/**
 * @typedef {{sourceName:string, targetName:string, version:string, sha256:string, shasum:string, integrity:string, size:number}} RegistryArtifact
 * @param {string} output
 * @param {string} specifier
 */
function packedFilename(output, specifier) {
  /** @type {unknown} */
  let result;
  try {
    result = JSON.parse(output);
  } catch (error) {
    throw new Error(
      `npm pack ${specifier} did not return valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  /** @type {unknown} */
  const entry = Array.isArray(result) && result.length === 1 ? result[0] : null;
  if (
    entry === null ||
    typeof entry !== 'object' ||
    !('filename' in entry) ||
    typeof entry.filename !== 'string' ||
    !entry.filename.endsWith('.tgz') ||
    path.basename(entry.filename) !== entry.filename
  ) {
    throw new Error(`${specifier} npm pack must return exactly one tarball`);
  }
  return entry.filename;
}

/**
 * @param {{release: {packages: readonly RegistryArtifact[]}, registryUrl:string,
 *   env?: NodeJS.ProcessEnv, workDir:string, runImpl?:typeof runAsync}} options
 */
async function verifyRegistryCohort({
  release,
  registryUrl,
  env = {},
  workDir,
  runImpl = runAsync,
}) {
  if (!Array.isArray(release.packages) || release.packages.length === 0) {
    throw new Error('Registry cohort verification requires release packages');
  }
  const downloadsDir = path.join(workDir, 'registry-downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });

  /** @param {RegistryArtifact} item */
  async function verifyPackage(item) {
    const specifier = `${item.targetName}@${item.version}`;
    const packageDir = path.join(downloadsDir, item.sha256.slice(0, 16));
    fs.mkdirSync(packageDir, { recursive: true });
    const options = { cwd: packageDir, env };
    const packOutput = await runImpl(
      'npm',
      [
        'pack',
        specifier,
        '--json',
        '--ignore-scripts',
        '--pack-destination',
        packageDir,
        '--registry',
        registryUrl,
      ],
      options,
    );
    const filename = packedFilename(packOutput, specifier);
    const downloadedTarball = path.join(packageDir, filename);
    if (!fs.existsSync(downloadedTarball)) {
      throw new Error(
        `${specifier} downloaded tarball is missing: ${downloadedTarball}`,
      );
    }
    const downloaded = assertRegistryTarballBytes(
      item,
      fs.readFileSync(downloadedTarball),
    );
    const dist = await resolveRegistryPackageDist(
      item.targetName,
      item.version,
      {
        registryUrl,
        ...options,
        run: async (command, args) => ({
          stdout: await runImpl(command, args, options),
        }),
      },
    );
    assertRegistryDistMatches(item, dist);

    return {
      sourceName: item.sourceName,
      targetName: item.targetName,
      version: item.version,
      sha256: downloaded.sha256,
      shasum: downloaded.shasum,
      integrity: downloaded.integrity,
    };
  }

  // Read-only workers drain before workDir cleanup, even when one fails.
  const results = await mapWithConcurrency(release.packages, 8, verifyPackage);

  return {
    packageCount: results.length,
    packages: results,
  };
}

export { verifyRegistryCohort };
