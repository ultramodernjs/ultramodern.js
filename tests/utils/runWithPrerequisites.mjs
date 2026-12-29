import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { yaml } from '@modern-js/utils';
import { spawn, spawnSync } from 'cross-spawn';
import {
  collectSidecarPackages,
  stageSidecarPackages,
  validateAliasConsistency,
  writeSidecarStagingManifest,
} from '../../scripts/ultramodern-publish/lib/prepare-bleedingdev-packages/sidecars.mjs';
import { packProjects, runPackingCommand } from './packagePacking.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/**
 * @param {string[]} args
 * @param {import('node:child_process').SpawnSyncOptions & {encoding?: 'utf8'}} options
 */
export function runPnpm(args, options) {
  const result = spawnSync('pnpm', args, { encoding: 'utf8', ...options });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `pnpm ${args.join(' ')} failed in ${options.cwd}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    );
  }
  return result.stdout;
}

/**
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} options
 */
export function runPnpmAsync(args, options) {
  return runPackingCommand('pnpm', args, options, spawn);
}

/** Every edge onto a `@bleedingdev/*` package: an `npm:` alias or a direct name.
 * @param {Partial<Record<'dependencies' | 'devDependencies' | 'optionalDependencies', Record<string, unknown>>>} packageJson
 */
export function bleedingdevEdges(packageJson) {
  const edges = [];
  /** @type {(keyof typeof packageJson)[]} */
  const blocks = ['dependencies', 'devDependencies', 'optionalDependencies'];
  for (const block of blocks) {
    for (const [name, spec] of Object.entries(packageJson[block] ?? {})) {
      if (typeof spec !== 'string') continue;
      const alias = /^npm:(@bleedingdev\/[^@]+)@(.+)$/u.exec(spec);
      if (alias !== null) {
        edges.push({ name, spec, target: alias[1], version: alias[2] });
      } else if (name.startsWith('@bleedingdev/')) {
        edges.push({ name, spec, target: name, version: spec });
      }
    }
  }
  return edges;
}

/** Stage and pack the release sidecars with the publish workflow's own code.
 * @param {string} outputDir
 */
export async function packTestSidecars(outputDir) {
  const staged = await stageSidecarPackages(
    collectSidecarPackages(),
    outputDir,
  );
  validateAliasConsistency([], staged);
  const { manifest } = writeSidecarStagingManifest(outputDir, staged);
  return Object.fromEntries(
    manifest.packages.map(item => {
      const tarball = path.join(outputDir, item.tarballPath);
      return [
        item.name,
        { tarball, version: item.version, integrity: item.sha256 },
      ];
    }),
  );
}

// The runner is the only writer. Workers consume tarballs and framework dist
// after this phase finishes; no worker discovers or rebuilds stale packages.
/** @param {string} outputDir */
export async function packTestPackages(outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const manifest = path.join(outputDir, 'packages.json');
  // A failed refresh cannot leave an older successful manifest consumable.
  fs.rmSync(manifest, { force: true });
  /** @type {unknown} */
  const listed = JSON.parse(
    runPnpm(['--filter', '@modern-js/*', 'list', '--depth', '-1', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }),
  );
  if (!Array.isArray(listed)) throw new TypeError('Expected pnpm project list');
  const projects = [];
  const packagesRoot = path.join(repoRoot, 'packages') + path.sep;
  for (const entry of listed) {
    /** @type {unknown} */
    const project = entry;
    if (typeof project !== 'object' || project === null) {
      throw new TypeError('Expected pnpm project');
    }
    if ('private' in project && Boolean(project.private)) continue;
    if (!('path' in project) || typeof project.path !== 'string') {
      throw new TypeError('Expected pnpm project path');
    }
    if (!path.normalize(project.path).startsWith(packagesRoot)) continue;
    if (!('name' in project) || typeof project.name !== 'string') {
      throw new TypeError('Expected pnpm package name');
    }
    projects.push({ name: project.name, path: project.path });
  }
  const packages = await packProjects(projects, outputDir, {
    run: runPnpmAsync,
  });
  const sidecars = await packTestSidecars(outputDir);
  const workspace = yaml.load(
    fs.readFileSync(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  );
  if (typeof workspace !== 'object' || workspace === null) {
    throw new TypeError('Expected workspace configuration');
  }
  const allowBuilds =
    'allowBuilds' in workspace ? workspace.allowBuilds : undefined;
  fs.writeFileSync(
    manifest,
    `${JSON.stringify({ packages, sidecars, allowBuilds }, null, 2)}\n`,
  );
  return manifest;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--pack-only' && args.length === 2 && args[1] !== undefined) {
    console.log(await packTestPackages(path.resolve(args[1])));
    return;
  }
  const prepared = args[0] === '--prepared';
  if (prepared) args.shift();
  if (args.shift() !== '--' || args[0] === undefined) {
    throw new Error(
      'Usage: runWithPrerequisites.mjs [--prepared] -- <command> [args]',
    );
  }
  const inheritedManifest =
    process.env['MODERN_TEST_PACKAGE_MANIFEST'] || undefined;
  if (!prepared && inheritedManifest === undefined) {
    runPnpm(['run', 'prepare-build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
  let outputDir;
  try {
    let manifest = inheritedManifest;
    if (manifest === undefined) {
      outputDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'modern-test-packages-'),
      );
      manifest = await packTestPackages(outputDir);
    }
    const child = spawn(args[0], args.slice(1), {
      cwd: process.cwd(),
      env: { ...process.env, MODERN_TEST_PACKAGE_MANIFEST: manifest },
      stdio: 'inherit',
    });
    const interrupt = () => child.kill('SIGINT');
    const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    try {
      process.exitCode = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) =>
          resolve(code ?? (signal !== null ? 1 : 0)),
        );
      });
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  } finally {
    if (outputDir !== undefined)
      fs.rmSync(outputDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
