import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectNpmTarball,
  readNpmTarballFile,
} from '../../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { qualify as qualifyAdapter } from '../octane-corrections/qualify.mjs';
import { qualify as qualifyRouter } from '../router-corrections/qualify.mjs';
import {
  portableExports,
  sourcePatches,
} from '../router-corrections/reconstruct.mjs';
import { assetFilename, exactKeys, integrity, sha256 } from './protocol.mjs';
import { applyExactPatch } from './reconstruct.mjs';
import { readBytes } from './transport.mjs';

/**
 * @typedef {Omit<import('node:child_process').ExecFileSyncOptions,'cwd'|'env'>} RunOptions
 * @typedef {(command:string,args:string[],options:RunOptions & {cwd:string,env:NodeJS.ProcessEnv})=>string|Buffer|undefined} Execute
 * @typedef {{execute?:Execute,owner?:string,pnpmBinary?:string}} BuildOptions
 * @typedef {{(command:string,args:string[],cwd:string,options:RunOptions & {encoding:'utf8'}):string, (command:string,args:string[],cwd:string,options:RunOptions & {stdio:'pipe',encoding?:null}):Buffer, (command:string,args:string[],cwd?:string,options?:RunOptions):string|Buffer|undefined}} Run
 * @typedef {{run:Run,disk:()=>void,register:(directory:string,kind:string)=>void}} Runner
 * @typedef {Runner & {root:string,env:NodeJS.ProcessEnv,pnpmBinary:string}} Workspace
 * @typedef {{patchPath:string,patchSha256:string,upstream:{repository:string,commit:string,request:string,integrity:string,licenseSha256:string,sourceArchiveIntegrity:string}}} Recipe
 * @typedef {(url:string, init:RequestInit)=>Promise<Response>} FetchArtifact
 * @typedef {{workDirectory:string,packedDirectory?:string|undefined}} Directories
 * @typedef {Directories & {item:Recipe,fetchArtifact?:FetchArtifact}} SourceOptions
 * @typedef {'octane'|'@octanejs/rspack-plugin'} RuntimeName
 * @typedef {{sourceArchiveBytes:Buffer,builtPatchBytes:Buffer,licenseBytes:Buffer}} Receipt
 * @typedef {{source:{commit:string,url:string,sha256:string},sourceIntegrity:string,packages:{name:string,url:string,integrity:string,version:string}[],runtimePair:Record<RuntimeName,{licenseSha256:string,patchPath:string}>,dependencyDirectory:string,patches:string[]}} RuntimeInputs
 * @typedef {(options:{work:string,expectedPatches:Record<RuntimeName,Buffer>,writePatch:false,runner:Runner,pnpm:string,inputs:RuntimeInputs})=>Promise<Record<RuntimeName,Receipt>>} RuntimeQualifier
 */

const repo = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
export const qualificationToolchains = Object.freeze({
  router: Object.freeze({
    node: '26.15.1',
    pnpm: '11.21.0',
    binaryVariable: 'NATIVE_ROUTER_PNPM',
  }),
  adapter: Object.freeze({
    node: '26.15.1',
    pnpm: '11.21.0',
    binaryVariable: 'NATIVE_ROUTER_PNPM',
  }),
  runtime: Object.freeze({
    node: '26.15.1',
    pnpm: '12.31.0',
    binaryVariable: 'NATIVE_RUNTIME_PNPM',
  }),
});
export const owningLicenses = Object.freeze({
  '@tanstack/router-core':
    'a405ee70c632bb938acb7ac5f210e814409b3760ea9d2329d8ed8ffcfd11a0e7',
  '@octanejs/tanstack-router':
    '4b83c082bc5305628aceda4130f495f30a6b992389b8d19229d508d38bc09a36',
  '@octanejs/rspack-plugin':
    '4b83c082bc5305628aceda4130f495f30a6b992389b8d19229d508d38bc09a36',
  octane: 'fe9a7b24f2d1540df1a4d273ba9b4b081844ecd1142839def5b7f242a13203b8',
});
/**
 * @template {object} T
 * @param {T} table
 * @param {string} name
 * @returns {name is keyof T & string}
 */
function hasOwner(table, name) {
  return Object.hasOwn(table, name);
}
/**
 * @param {string} name
 * @param {string} licenseSha256
 */
export function assertOwningLicense(name, licenseSha256) {
  assert(
    hasOwner(owningLicenses, name),
    'Unknown native package license authority',
  );
  assert.equal(
    licenseSha256,
    owningLicenses[name],
    `${name}: recipe differs from its owning package license`,
  );
}
/**
 * @param {string} owner
 */
function toolchainFor(owner) {
  assert(
    hasOwner(qualificationToolchains, owner),
    'Unknown native owning toolchain',
  );
  return qualificationToolchains[owner];
}

/** Build commands never inherit a workflow token or package-manager policy overrides. */
export function buildEnvironment(env = process.env) {
  const allowed = new Set([
    'PATH',
    'HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'USERPROFILE',
    'CI',
    'LANG',
    'LC_ALL',
    'TZ',
  ]);
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => allowed.has(key)),
  );
}
/**
 * @param {Buffer} bytes
 */
export function assertRouterBuildLock(bytes) {
  assert.equal(
    sha256(bytes),
    '54c9ac0c4e2a41b77a82ecd19d0066070df917d56dfa3dbf4d6102b58637cf3d',
    'Router source qualification build lock differs from the owning build',
  );
}
/**
 * @param {{node?:string,pnpm?:string}} versions
 * @param {string} owner
 */
export function assertToolchain(
  { node = process.versions.node, pnpm } = {},
  owner = 'router',
) {
  const expected = toolchainFor(owner);
  assert.equal(
    node,
    expected.node,
    `${owner}: Native owning build Node toolchain differs from qualification`,
  );
  assert.equal(
    pnpm,
    expected.pnpm,
    `${owner}: Native owning build needs pnpm ${expected.pnpm}`,
  );
}
/**
 * @template T
 * @param {string} workDirectory
 * @param {string} label
 * @param {(workspace:Workspace)=>T} operation
 * @param {BuildOptions} options
 */
export async function ownedQualification(
  workDirectory,
  label,
  operation,
  {
    execute = execFileSync,
    owner = 'router',
    pnpmBinary = process.env[toolchainFor(owner).binaryVariable] ?? 'pnpm',
  } = {},
) {
  toolchainFor(owner);
  assert.equal(typeof pnpmBinary, 'string');
  assert(
    pnpmBinary === 'pnpm' || path.isAbsolute(pnpmBinary),
    'Owning pnpm binary must be absolute',
  );
  assert(
    path.isAbsolute(workDirectory),
    'Absolute owned qualification parent required',
  );
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(workDirectory), `native-${label}-`),
  );
  const artifactOwner = `native-qualification-${process.pid}-${path.basename(root)}`;
  /** @type {Set<string>} */
  const registered = new Set();
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...buildEnvironment(), OWNED_TEMP_DIR: root };
  /**
   * @overload
   * @param {string} command
   * @param {string[]} args
   * @param {string} cwd
   * @param {RunOptions & {encoding:'utf8'}} options
   * @returns {string}
   */
  /**
   * @overload
   * @param {string} command
   * @param {string[]} args
   * @param {string} cwd
   * @param {RunOptions & {stdio:'pipe',encoding?:null}} options
   * @returns {Buffer}
   */
  /**
   * @overload
   * @param {string} command
   * @param {string[]} args
   * @param {string} [cwd]
   * @param {RunOptions} [options]
   * @returns {string|Buffer|undefined}
   */
  /**
   * @param {string} command
   * @param {string[]} args
   * @param {string} [cwd]
   * @param {RunOptions} [options]
   */
  function run(command, args, cwd = root, options = {}) {
    assert(
      cwd === root || cwd.startsWith(`${root}${path.sep}`),
      'Build commands stay inside their operation',
    );
    if (command === 'pnpm') command = pnpmBinary;
    if (command === pnpmBinary && args[0] === 'install') {
      // Owning suites predate portable CI; retain their install semantics but
      // never use their workstation-specific store paths or a per-worktree store.
      args = args.filter(
        (arg, i) =>
          arg !== '--store-dir' &&
          args[i - 1] !== '--store-dir' &&
          !arg.startsWith('--config.package-import-method='),
      );
      const { HOME } = env;
      assert(typeof HOME === 'string');
      args = [
        ...args,
        '--store-dir',
        path.join(HOME, '.local/share/pnpm/store'),
        '--config.package-import-method=clone-or-copy',
      ];
    }
    try {
      return execute(command, args, { cwd, env, stdio: 'inherit', ...options });
    } finally {
      if (command === pnpmBinary && args[0] === 'install') {
        // pnpm may replace an empty registered node_modules directory. Renew
        // this operation's ownership against the actual resulting identity.
        for (const directory of registered)
          if (
            directory.startsWith(`${cwd}${path.sep}`) &&
            path.basename(directory) === 'node_modules' &&
            fs.existsSync(directory)
          )
            register(directory, 'dependencies');
      }
    }
  }
  const disk = () => {
    let stats = fs.statfsSync(root);
    if (
      process.platform === 'darwin' &&
      stats.bavail * stats.bsize < 80 * 1024 ** 3
    ) {
      run('/Users/satan/bin/safe-disk-janitor.sh', []);
      stats = fs.statfsSync(root);
    }
    assert(
      stats.bavail * stats.bsize >= 20 * 1024 ** 3,
      'Native qualification needs at least 20 GiB free',
    );
  };
  /** @type {Runner['register']} */
  const register = (directory, kind) => {
    assert(
      directory.startsWith(`${root}${path.sep}`),
      'Only this qualification owns its outputs',
    );
    fs.mkdirSync(directory, { recursive: true });
    if (process.platform === 'darwin') {
      run('/Users/satan/bin/disk-guardian-artifacts', [
        'register',
        directory,
        '--owner',
        artifactOwner,
        '--owner-pid',
        String(process.pid),
        '--grace-hours',
        '24',
        '--kind',
        kind,
      ]);
      registered.add(directory);
    }
  };
  try {
    const version = run('pnpm', ['--version'], root, {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
    assertToolchain({ pnpm: version }, owner);
    return await operation({ root, run, disk, register, env, pnpmBinary });
  } finally {
    try {
      for (const directory of [...registered].reverse())
        run('/Users/satan/bin/disk-guardian-artifacts', [
          'release',
          directory,
          '--owner',
          artifactOwner,
        ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}
/**
 * @param {Buffer} bytes
 * @param {string} directory
 */
export function unpackNpm(bytes, directory) {
  const inspected = inspectNpmTarball(bytes);
  fs.mkdirSync(directory);
  for (const file of inspected.files) {
    const absolute = path.join(directory, file.path);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, readNpmTarballFile(inspected, file.path), {
      flag: 'wx',
      mode: file.mode & 0o777,
    });
  }
  return inspected;
}
/**
 * @param {string} root
 */
function tree(root) {
  return fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(file => fs.lstatSync(path.join(root, file)).isFile())
    .sort();
}
/**
 * Exact byte equality with a bounded report. assert.deepEqual renders a diff
 * whose cost grows superlinearly with Buffer size, so a mismatch in a
 * multi-MiB patch or emitted file exhausts the runner instead of failing.

 * @param {Buffer} actual
 * @param {Buffer} expected
 * @param {string} label
 */
export function assertSameBytes(actual, expected, label) {
  if (actual.equals(expected)) return;
  let offset = 0;
  while (actual[offset] === expected[offset]) offset++;
  assert.fail(
    `${label}: bytes differ from offset ${offset}; actual ${actual.length} bytes ` +
      `sha256 ${sha256(actual)}, expected ${expected.length} bytes ` +
      `sha256 ${sha256(expected)}`,
  );
}
/**
 * @param {string} actual
 * @param {string} expected
 */
export function assertSameLayout(actual, expected) {
  const files = tree(actual);
  assert.deepEqual(files, tree(expected), 'Qualified npm file layout differs');
  for (const file of files) {
    assertSameBytes(
      fs.readFileSync(path.join(actual, file)),
      fs.readFileSync(path.join(expected, file)),
      `Qualified npm bytes differ: ${file}`,
    );
    assert.equal(
      fs.statSync(path.join(actual, file)).mode & 0o777,
      fs.statSync(path.join(expected, file)).mode & 0o777,
      `Qualified npm mode differs: ${file}`,
    );
  }
}
/** The reviewed canonical patches are histogram diffs; no git config may change their bytes.
 * @param {string} original
 * @param {string} corrected
 */
export function builtPatch(original, corrected, abbreviation = 10) {
  const result = spawnSync(
    'git',
    [
      'diff',
      '--no-index',
      '--diff-algorithm=histogram',
      '--unified=3',
      '--indent-heuristic',
      `--abbrev=${abbreviation}`,
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      original,
      corrected,
    ],
    {
      cwd: path.dirname(original),
      env: {
        ...buildEnvironment(),
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 ** 2,
    },
  );
  assert.equal(
    result.status,
    1,
    result.stderr || 'Expected an actual built package correction',
  );
  return Buffer.from(
    result.stdout
      .replaceAll(`a/${original.slice(1)}/`, 'a/')
      .replaceAll(`b/${corrected.slice(1)}/`, 'b/')
      .replaceAll(`a/${corrected.slice(1)}/`, 'a/')
      .replaceAll(`b/${original.slice(1)}/`, 'b/'),
  );
}
/**
 * @param {string} filename
 * @param {unknown} value
 */
function json(filename, value) {
  fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`);
}
/**
 * @param {Recipe} item
 * @param {string} directory
 * @param {FetchArtifact} fetchArtifact
 */
async function originalPackage(item, directory, fetchArtifact) {
  const bytes = await readBytes(item.upstream.request, { fetchArtifact });
  assert.equal(integrity(bytes), item.upstream.integrity);
  const inspected = unpackNpm(bytes, directory);
  assert.equal(
    sha256(readNpmTarballFile(inspected, 'LICENSE')),
    item.upstream.licenseSha256,
  );
  return bytes;
}
/**
 * @param {Recipe} item
 * @param {Buffer} bytes
 */
function assertPatch(item, bytes) {
  assert.equal(
    sha256(bytes),
    item.patchSha256,
    'Actual owning build differs from recipe patch digest',
  );
  assert.deepEqual(
    bytes,
    fs.readFileSync(item.patchPath),
    'Actual owning build differs from canonical npm-layout patch',
  );
}
/**
 * @param {{packedDirectory:string|undefined,name:string,corrected:string,root:string}} options
 */
function qualifiedTarget({ packedDirectory, name, corrected, root }) {
  if (packedDirectory === undefined || packedDirectory === '') return corrected;
  const archive = fs.readFileSync(
    path.join(
      packedDirectory,
      assetFilename(
        name,
        JSON.parse(
          fs.readFileSync(path.join(corrected, 'package.json'), 'utf8'),
        ).version,
      ),
    ),
  );
  const target = path.join(root, 'actual-release-package');
  unpackNpm(archive, target);
  assertSameLayout(target, corrected);
  return target;
}

/** Rebuild router CJS/ESM/maps/declarations, then run the owning source and packed suites.
 * @param {SourceOptions & {provenance:{sourcePatchSha256:string,routePathTypesPatchSha256:string}}} options
 */
export async function qualifyRouterSource({
  item,
  provenance,
  workDirectory,
  packedDirectory,
  fetchArtifact = fetch,
}) {
  assertOwningLicense('@tanstack/router-core', item.upstream.licenseSha256);
  return ownedQualification(
    workDirectory,
    'router',
    async ({ root, run, register, disk }) => {
      const here = path.join(
        repo,
        'scripts/ultramodern-renderers/router-corrections',
      );
      const original = path.join(root, 'original');
      const bytes = await originalPackage(item, original, fetchArtifact);
      fs.writeFileSync(path.join(root, 'upstream.tgz'), bytes);
      const git = path.join(root, 'upstream-git');
      fs.mkdirSync(git);
      run('git', ['init', '--quiet', git]);
      run('git', [
        '-C',
        git,
        'fetch',
        '--depth=1',
        '--no-tags',
        `https://github.com/${item.upstream.repository}.git`,
        item.upstream.commit,
      ]);
      assert.equal(
        run('git', ['-C', git, 'rev-parse', 'FETCH_HEAD'], root, {
          stdio: 'pipe',
          encoding: 'utf8',
        }).trim(),
        item.upstream.commit,
      );
      const sourceArchiveBytes = run(
        'git',
        [
          '-C',
          git,
          'archive',
          item.upstream.commit,
          'packages/router-core',
          'tsconfig.json',
          'LICENSE',
        ],
        root,
        { stdio: 'pipe', maxBuffer: 64 * 1024 ** 2 },
      );
      assert.equal(
        integrity(sourceArchiveBytes),
        item.upstream.sourceArchiveIntegrity,
      );
      const source = path.join(root, 'source');
      fs.mkdirSync(source);
      run('tar', ['-xf', '-', '-C', source], root, {
        input: sourceArchiveBytes,
        stdio: ['pipe', 'inherit', 'inherit'],
      });
      const pkg = path.join(source, 'packages/router-core');
      assertSameLayout(path.join(original, 'src'), path.join(pkg, 'src'));
      const licenseBytes = fs.readFileSync(path.join(source, 'LICENSE'));
      assert.equal(sha256(licenseBytes), item.upstream.licenseSha256);
      for (const [file, digest] of sourcePatches(provenance)) {
        const correction = fs.readFileSync(path.join(here, file));
        assert.equal(sha256(correction), digest, `${file}: source correction`);
        applyExactPatch(correction, source);
      }
      for (const file of fs.readdirSync(path.join(here, 'tests')))
        fs.copyFileSync(
          path.join(here, 'tests', file),
          path.join(pkg, 'tests', file),
        );
      const manifest = JSON.parse(
        fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'),
      );
      manifest.dependencies = {
        '@tanstack/history': '1.162.5',
        'cookie-es': '3.1.1',
        seroval: '1.6.7',
        'seroval-plugins': '1.6.7',
      };
      manifest.devDependencies = {
        '@tanstack/store': '0.11.2',
        '@types/node': '25.0.9',
        esbuild: '0.27.4',
        vite: '8.3.4',
        '@tanstack/vite-config': '0.5.2',
        vitest: '5.0.4',
        jsdom: '25.0.1',
        typescript: '6.0.2',
      };
      json(path.join(pkg, 'package.json'), manifest);
      json(path.join(source, 'package.json'), {
        private: true,
        type: 'module',
        packageManager: 'pnpm@11.21.0',
      });
      fs.writeFileSync(
        path.join(source, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/router-core\npackageImportMethod: clone-or-copy\n',
      );
      const buildLockBytes = fs.readFileSync(
        path.join(here, 'build-lock.yaml'),
      );
      assertRouterBuildLock(buildLockBytes);
      fs.writeFileSync(path.join(source, 'pnpm-lock.yaml'), buildLockBytes, {
        flag: 'wx',
      });
      disk();
      register(path.join(source, 'node_modules'), 'dependencies');
      register(path.join(pkg, 'node_modules'), 'dependencies');
      run(
        'pnpm',
        [
          'install',
          '--frozen-lockfile',
          '--ignore-scripts',
          '--config.package-import-method=clone-or-copy',
        ],
        source,
      );
      register(path.join(pkg, 'dist'), 'build');
      run('pnpm', ['exec', 'vite', 'build'], pkg);
      const corrected = path.join(root, 'corrected');
      fs.cpSync(original, corrected, { recursive: true });
      fs.cpSync(path.join(pkg, 'src'), path.join(corrected, 'src'), {
        recursive: true,
      });
      fs.rmSync(path.join(corrected, 'dist'), { recursive: true });
      fs.cpSync(path.join(pkg, 'dist'), path.join(corrected, 'dist'), {
        recursive: true,
      });
      json(
        path.join(corrected, 'package.json'),
        portableExports(
          JSON.parse(
            fs.readFileSync(path.join(original, 'package.json'), 'utf8'),
          ),
        ),
      );
      const builtPatchBytes = builtPatch(original, corrected);
      assertPatch(item, builtPatchBytes);
      const reconstructed = path.join(root, 'reconstructed');
      fs.cpSync(original, reconstructed, { recursive: true });
      applyExactPatch(builtPatchBytes, reconstructed);
      assertSameLayout(reconstructed, corrected);
      run(
        'pnpm',
        [
          'exec',
          'vitest',
          'run',
          '--typecheck.enabled=false',
          'dehydration-hook-loads',
          'server-route-lifecycle',
          'server-load-dehydration',
          'commit-location-public-href',
          'mask-inherit-search',
          'headers.test',
          'transformStreamWithRouter.test',
          'route-path-types.test',
        ],
        pkg,
      );
      run(
        'pnpm',
        [
          'exec',
          'vitest',
          'run',
          '--typecheck.only',
          'mask-inherit-search',
          'headers',
          'transformStreamWithRouter',
          'route-path-types',
        ],
        pkg,
      );
      const actual = qualifiedTarget({
        packedDirectory,
        name: '@tanstack/router-core',
        corrected: reconstructed,
        root,
      });
      qualifyRouter({
        root,
        pkg,
        reconstructed: actual,
        here,
        run,
        register,
        disk,
      });
      return { sourceArchiveBytes, builtPatchBytes, licenseBytes };
    },
  );
}

/** The adapter's published layout is source; its actual compilation is the owning Vite test plugin.
 * @param {SourceOptions} options
 */
export async function qualifyAdapterSource({
  item,
  workDirectory,
  packedDirectory,
  fetchArtifact = fetch,
}) {
  const name = '@octanejs/tanstack-router';
  assertOwningLicense(name, item.upstream.licenseSha256);
  const { pinnedAdapterCandidate } = await import(
    '../octane-corrections/qualify-shared-core-peer.mjs'
  );
  const { adapter, source } = pinnedAdapterCandidate();
  assert.equal(
    item.upstream.repository,
    'octanejs/octane',
    'Adapter source repository',
  );
  assert.equal(item.upstream.commit, source.commit, 'Adapter source commit');
  assert.equal(item.upstream.request, adapter.url, 'Adapter npm request');
  assert.equal(
    item.upstream.integrity,
    adapter.integrity,
    'Adapter npm digest',
  );
  const { assertSharedCoreManifest, sharedCoreManifest } = await import(
    '../octane-corrections/shared-core-peer.mjs'
  );
  return ownedQualification(
    workDirectory,
    'adapter',
    async ({ root, run, register, disk }) => {
      const here = path.join(
        repo,
        'scripts/ultramodern-renderers/octane-corrections',
      );
      const sourceArchiveBytes = await readBytes(source.url, { fetchArtifact });
      assert.equal(sha256(sourceArchiveBytes), source.sha256);
      assert.equal(
        integrity(sourceArchiveBytes),
        item.upstream.sourceArchiveIntegrity,
      );
      const archive = path.join(root, 'source.tgz');
      fs.writeFileSync(archive, sourceArchiveBytes);
      const sourceRoot = path.join(root, 'source');
      fs.mkdirSync(sourceRoot);
      run('tar', ['-xzf', archive, '--strip-components=1', '-C', sourceRoot]);
      const original = path.join(root, 'original');
      await originalPackage(item, original, fetchArtifact);
      const licenseBytes = fs.readFileSync(path.join(sourceRoot, 'LICENSE'));
      assert.equal(sha256(licenseBytes), item.upstream.licenseSha256);
      const sourcePackage = path.join(sourceRoot, 'packages/tanstack-router');
      assertSameLayout(
        path.join(original, 'src'),
        path.join(sourcePackage, 'src'),
      );
      const corrected = path.join(root, 'corrected');
      fs.cpSync(original, corrected, { recursive: true });
      const builtPatchBytes = fs.readFileSync(item.patchPath);
      assertPatch(item, builtPatchBytes);
      applyExactPatch(builtPatchBytes, corrected);
      const actual = qualifiedTarget({
        packedDirectory,
        name: '@octanejs/tanstack-router',
        corrected,
        root,
      });
      assertSharedCoreManifest(
        JSON.parse(fs.readFileSync(path.join(actual, 'package.json'), 'utf8')),
      );
      await qualifyAdapter({
        packedDirectory,
        assertSameLayout,
        work: root,
        sourceRoot,
        corrected: actual,
        here,
        run,
        disk,
        register,
        /** @param {string} directory @param {string} patch */
        applyExactPatch: (directory, patch) =>
          applyExactPatch(fs.readFileSync(patch), directory),
        /** @param {Buffer} bytes @param {string} expected */
        verifyIntegrity: (bytes, expected) =>
          assert.equal(integrity(bytes), expected),
      });
      assertSameLayout(
        path.join(sourcePackage, 'src'),
        path.join(corrected, 'src'),
      );
      // Derive source-layout npm bytes independently, after the owning suite
      // compiled and checked source/packed layouts. Never return a patch-file
      // read as if it were proof of a built correction.
      const emitted = path.join(root, 'source-emitted-npm');
      fs.cpSync(original, emitted, { recursive: true });
      fs.cpSync(path.join(sourcePackage, 'src'), path.join(emitted, 'src'), {
        recursive: true,
      });
      const emittedManifest = JSON.parse(
        fs.readFileSync(path.join(original, 'package.json'), 'utf8'),
      );
      const peerManifest = sharedCoreManifest(emittedManifest);
      assertSharedCoreManifest(peerManifest);
      json(path.join(emitted, 'package.json'), peerManifest);
      const actualBuiltPatch = builtPatch(original, emitted);
      assertPatch(item, actualBuiltPatch);
      return {
        sourceArchiveBytes,
        builtPatchBytes: actualBuiltPatch,
        licenseBytes,
      };
    },
    { owner: 'adapter' },
  );
}

/** @type {readonly RuntimeName[]} */
export const runtimePairNames = Object.freeze([
  'octane',
  '@octanejs/rspack-plugin',
]);
const runtimeOwnerModule = '../octane-corrections/qualify-runtime.mjs';
/**
 * @param {RuntimeName} name
 * @param {Recipe} item
 * @param {RuntimeInputs} inputs
 */
function assertRuntimeIdentity(name, item, inputs) {
  assertOwningLicense(name, item.upstream.licenseSha256);
  assert.equal(
    item.upstream.licenseSha256,
    inputs.runtimePair[name].licenseSha256,
    `${name}: recipe differs from its owning package license`,
  );
  const upstream = inputs.packages.find(input => input.name === name);
  assert(upstream, `${name}: no owning runtime package`);
  assert.equal(
    item.upstream.request,
    upstream.url,
    `${name}: runtime recipe has another package identity`,
  );
  assert.equal(
    item.upstream.integrity,
    upstream.integrity,
    `${name}: runtime recipe has another upstream archive`,
  );
  assert.equal(
    item.upstream.repository,
    'octanejs/octane',
    `${name}: runtime recipe has another owning repository`,
  );
  assert.equal(
    item.upstream.commit,
    inputs.source.commit,
    `${name}: runtime recipe has another owning source`,
  );
  assert.equal(
    item.upstream.sourceArchiveIntegrity,
    inputs.sourceIntegrity,
    `${name}: runtime recipe has another owning source archive`,
  );
  assert(
    typeof item.patchPath === 'string' &&
      item.patchPath
        .split(path.sep)
        .join('/')
        .endsWith(`/${inputs.runtimePair[name].patchPath}`),
    `${name}: runtime recipe patch is not the owning patch path`,
  );
  const expectedPatch = fs.readFileSync(item.patchPath);
  assert.equal(
    sha256(expectedPatch),
    item.patchSha256,
    `${name}: runtime recipe patch digest mismatch`,
  );
  return { upstream, expectedPatch };
}

/** Adapter to the one owning runtime build, which qualifies octane and its
 * Rspack plugin together. Every package receipt is checked against its own
 * recipe. A failed query/HMR gate propagates; reconstruction or a current
 * unqualified patch can never produce this receipt. Every identity is checked
 * against the same owning 0.20 inputs passed to the qualifier.
 * @param {Directories & {items:Record<RuntimeName,Recipe>}} options
 * @param {{qualifier?:RuntimeQualifier,execute?:Execute,pnpmBinary?:string}} dependencies
 */
export async function qualifyRuntimePairSource(
  { items, workDirectory, packedDirectory },
  { qualifier, execute = execFileSync, pnpmBinary } = {},
) {
  // Keep the owning build out of the producer CLI's inventory/publish closure.
  const owner = await import(runtimeOwnerModule);
  /** @type {RuntimeInputs} */
  const inputs = owner.octane20RuntimeInputs();
  /** @type {RuntimeQualifier} */
  const qualify = qualifier ?? owner.qualifyRuntimePair;
  exactKeys(inputs.runtimePair, runtimePairNames, 'owning runtime pair');
  exactKeys(items, runtimePairNames, 'runtime owning pair recipe');
  const identities = {
    octane: assertRuntimeIdentity('octane', items.octane, inputs),
    '@octanejs/rspack-plugin': assertRuntimeIdentity(
      '@octanejs/rspack-plugin',
      items['@octanejs/rspack-plugin'],
      inputs,
    ),
  };
  return ownedQualification(
    workDirectory,
    'runtime',
    async ({ root, run, disk, register, pnpmBinary }) => {
      const receipts = await qualify({
        work: path.join(root, 'owning-build'),
        expectedPatches: {
          octane: identities.octane.expectedPatch,
          '@octanejs/rspack-plugin':
            identities['@octanejs/rspack-plugin'].expectedPatch,
        },
        writePatch: false,
        runner: { run, disk, register },
        pnpm: pnpmBinary,
        inputs,
      });
      exactKeys(receipts, runtimePairNames, 'runtime owning pair receipt');
      for (const name of runtimePairNames) {
        exactKeys(
          receipts[name],
          ['sourceArchiveBytes', 'builtPatchBytes', 'licenseBytes'],
          `${name}: runtime owning byte receipt`,
        );
        for (const bytes of Object.values(receipts[name]))
          assert(
            Buffer.isBuffer(bytes),
            `${name}: owning runtime must return actual bytes`,
          );
      }
      // Each gate covers both packages before the next, so a foreign or
      // swapped patch is reported as such, ahead of any license/source gate.
      for (const name of runtimePairNames)
        assertSameBytes(
          receipts[name].builtPatchBytes,
          identities[name].expectedPatch,
          `${name}: runtime owning build differs from recipe patch`,
        );
      for (const name of runtimePairNames)
        assertOwningLicense(name, sha256(receipts[name].licenseBytes));
      for (const name of runtimePairNames)
        assert.equal(
          integrity(receipts[name].sourceArchiveBytes),
          items[name].upstream.sourceArchiveIntegrity,
          `${name}: owning runtime source archive`,
        );
      if (packedDirectory !== undefined && packedDirectory !== '')
        for (const name of runtimePairNames) {
          // The owning qualifier already ran source/build/packed gates. Bind
          // each transported layout as well, without replacing those gates.
          const item = items[name];
          const work = path.join(root, 'transported', name);
          const actual = path.join(work, 'actual');
          const original = path.join(work, 'upstream');
          fs.mkdirSync(work, { recursive: true });
          const bytes = await readBytes(item.upstream.request);
          assert.equal(integrity(bytes), item.upstream.integrity);
          unpackNpm(bytes, original);
          applyExactPatch(receipts[name].builtPatchBytes, original);
          unpackNpm(
            fs.readFileSync(
              path.join(
                packedDirectory,
                assetFilename(name, identities[name].upstream.version),
              ),
            ),
            actual,
          );
          assertSameLayout(actual, original);
        }
      return receipts;
    },
    {
      owner: 'runtime',
      execute,
      ...(pnpmBinary !== undefined && pnpmBinary !== '' ? { pnpmBinary } : {}),
    },
  );
}
