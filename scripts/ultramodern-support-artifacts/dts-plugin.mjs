import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { gunzipSync } from 'node:zlib';
import {
  EFFECT_TSGO_VERSION,
  TSRS_VERSION,
} from '../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';
import {
  applyExactPatch,
  packFiles,
} from '../ultramodern-artifacts/reconstruct.mjs';
import { buildEnvironment } from '../ultramodern-dependencies/otel-corrections/portable.mjs';
import { authenticateArchive } from '../ultramodern-dependencies/test-peer-corrections/authenticate.mjs';
import identity from './dts-plugin-registry.json' with { type: 'json' };
import {
  inputs,
  inspectSupportTarball,
  supportProtocol as protocol,
} from './protocol.mjs';

const name = 'rsbuild-plugin-dts';
const root = fileURLToPath(new URL('../../', import.meta.url));
// Exact consumer toolchain; Rslib and its own plugin dependency stay unpatched.
const fixtureDependencies = Object.freeze({
  '@rslib/core': '1.1.4',
  '@rsbuild/core': '2.3.10',
  tsrs: TSRS_VERSION,
  '@effect/tsgo': EFFECT_TSGO_VERSION,
});
const declaration =
  "export const greet = (name: string): string => 'hi ' + name;\n";
const cases = {
  declaration,
  'compiler-error': "export const count: number = 'not a number';\n",
  // Type-checks cleanly; naming dts-inner is only required to emit declarations.
  'emit-only':
    "import { make } from 'dts-outer';\nexport const value = make();\n",
};
const localPackages = {
  'dts-inner': {
    'package.json': {
      name: 'dts-inner',
      version: '1.0.0',
      type: 'module',
      exports: { '.': { types: './index.d.ts', default: './index.js' } },
    },
    'index.d.ts': "export interface Inner {\n  readonly kind: 'inner';\n}\n",
    'index.js': 'export {};\n',
  },
  'dts-outer': {
    'package.json': {
      name: 'dts-outer',
      version: '1.0.0',
      type: 'module',
      exports: { '.': { types: './index.d.ts', default: './index.js' } },
      dependencies: { 'dts-inner': 'file:../dts-inner' },
    },
    'index.d.ts':
      "import type { Inner } from 'dts-inner';\nexport declare function make(): Inner;\n",
    'index.js': "export const make = () => ({ kind: 'inner' });\n",
  },
};

/**
 * @param {string} directory
 * @param {string} [relative]
 * @param {Map<string, Buffer>} [files]
 */
function readTree(directory, relative = '', files = new Map()) {
  for (const entry of fs.readdirSync(path.join(directory, relative), {
    withFileTypes: true,
  })) {
    const file = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) readTree(directory, file, files);
    else {
      assert(entry.isFile(), `${file}: regular package file required`);
      files.set(file, fs.readFileSync(path.join(directory, file)));
    }
  }
  return files;
}
/**
 * @param {string} directory
 * @param {Record<string, string | object>} files
 */
function writeFiles(directory, files) {
  for (const [file, content] of Object.entries(files)) {
    const absolute = path.join(directory, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(
      absolute,
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
}
// pnpm links dependency bins under an installed package's own node_modules;
// npm archives cannot contain that directory, so everything else must match.
/** @param {string} directory */
function installedDigests(directory) {
  const files = readTree(directory);
  for (const file of files.keys())
    if (file.startsWith('node_modules/')) files.delete(file);
  return digests(files);
}
/** @param {ReadonlyMap<string, Buffer>} files */
const digests = files =>
  Object.fromEntries(
    [...files]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([file, bytes]) => [file, protocol.sha256(bytes)]),
  );

// Rebuild the corrected npm layout with the generic release mechanism: exact
// authenticated bytes plus the canonical patch, no offset or fuzz.
/**
 * @param {{files: readonly {path: string, mode: number}[], fileContents: ReadonlyMap<string, Buffer>}} original
 * @param {Buffer} patch
 * @param {string} directory
 */
function reconstruct(original, patch, directory) {
  for (const file of original.files) {
    const absolute = path.join(directory, file.path);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    const bytes = original.fileContents.get(file.path);
    assert(Buffer.isBuffer(bytes), `missing archive file: ${file.path}`);
    fs.writeFileSync(absolute, bytes, {
      flag: 'wx',
      mode: file.mode & 0o777,
    });
  }
  applyExactPatch(patch, directory);
  const files = readTree(directory);
  return {
    files,
    archive: packFiles(
      new Map(
        [...files].map(([file, bytes]) => [
          file,
          { bytes, mode: fs.statSync(path.join(directory, file)).mode },
        ]),
      ),
    ),
  };
}

// The adapter only exposes the version and path of the official Effect tsrs compiler.
/**
 * @typedef {(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => {status: number, output: string}} Run
 * @param {{fixture: string, directory: string, run: Run, env: NodeJS.ProcessEnv}} options
 */
async function nativeAdapter({ fixture, directory, run, env }) {
  const { resolveOfficialTsrs } = await import(
    '../../packages/solutions/app-tools-extensions/src/build-config/internal-effect-discovery.ts'
  );
  const compiler = resolveOfficialTsrs(path.join(fixture, 'package.json'));
  const {
    executable,
    effectVersion,
    tsrsVersion,
    typescriptVersion,
    typescriptCommit,
  } = compiler;
  const stamp = run(executable, ['--version'], fixture, env);
  assert.equal(stamp.status, 0, stamp.output);
  assert.equal(
    stamp.output.trim(),
    `Version ${typescriptVersion}+effect-tsgo.${effectVersion} (tsrs ${tsrsVersion}, microsoft/TypeScript@${typescriptCommit.slice(0, 12)})`,
  );
  fs.mkdirSync(directory);
  writeFiles(directory, {
    'package.json': '{"type":"commonjs"}\n',
    'compiler.cjs': `exports.version = ${JSON.stringify(typescriptVersion)};\n`,
    'getExePath.js': `module.exports = () => {\n  process.env.TSRS_CHECKER_ASSIGNMENT = "go";\n  return ${JSON.stringify(executable)};\n};\n`,
  });
  return { executable, typescriptPath: path.join(directory, 'compiler.cjs') };
}

/**
 * Closed rsbuild-plugin-dts@1.1.4 qualifier. Source mode authenticates the
 * npm source and reconstructs the corrected archive; packed mode installs the
 * actual transported archive. Both prove, with unchanged @rslib/core 1.1.4 and
 * the real Effect tsrs TypeScript 7.1 adapter, that the registry plugin fails
 * on typescript/sync while the corrected plugin emits declarations and still
 * reports compiler and declaration-emit diagnostics.
 * @param {{
 *   workDirectory: string,
 *   toolchain: {storeDirectory: string, node?: string, pnpm?: string},
 *   payload?: Buffer | undefined,
 *   run?: (command: string, args: string[], options: import('node:child_process').SpawnSyncOptionsWithStringEncoding) => Pick<import('node:child_process').SpawnSyncReturns<string>, 'error' | 'status' | 'stdout' | 'stderr'>,
 *   log?: (output: string) => void,
 *   fetchBytes?: (url: string) => Promise<Uint8Array>
 * }} options
 */
export async function qualifyDtsPlugin(options) {
  const {
    workDirectory,
    toolchain,
    payload,
    run: spawn = spawnSync,
    log = console.log,
    fetchBytes = async url => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      assert(response.ok, `fetch ${url}: ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
  } = options;
  assert(path.isAbsolute(workDirectory), 'absolute workDirectory required');
  assert(
    path.isAbsolute(toolchain.storeDirectory),
    'external storeDirectory required',
  );
  assert(
    !Object.hasOwn(options, 'payload') || Buffer.isBuffer(payload),
    'packed qualification requires archive bytes',
  );
  const input = inputs[name];
  assert.equal(input.version, protocol.cohort[name]);
  assert.equal(identity.name, name);
  assert.equal(identity.version, input.version);
  assert.equal(identity.tarball, input.upstream.request);
  assert.equal(identity.integrity, input.upstream.integrity);
  assert.equal(input.upstream.kind, 'authenticated-npm-source');
  assert.equal(input.upstream.sourceArchiveIntegrity, input.upstream.integrity);
  const patch = fs.readFileSync(path.join(root, input.patchPath));
  assert.equal(protocol.sha256(patch), input.patchSha256, 'canonical patch');
  fs.mkdirSync(workDirectory, { recursive: true });
  const work = fs.realpathSync(workDirectory);
  fs.mkdirSync(toolchain.storeDirectory, { recursive: true });
  const store = fs.realpathSync(toolchain.storeDirectory);
  assert(
    store !== work && !store.startsWith(work + path.sep),
    'store must be external to workDirectory',
  );
  const node = toolchain.node ?? process.execPath;
  const pnpm = toolchain.pnpm ?? 'pnpm';
  const temporary = fs.mkdtempSync(path.join(work, 'dts-plugin-'));
  const fixture = path.join(temporary, 'fixture');
  const environment = {
    ...buildEnvironment(),
    CI: 'true',
    TMPDIR: temporary,
  };
  /** @type {Run} */
  const run = (command, args, cwd, env = environment) => {
    const result = spawn(command, args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 300000,
      maxBuffer: 32 * 1024 * 1024,
    });
    assert.equal(result.error, undefined, String(result.error));
    assert(
      typeof result.status === 'number',
      `${command} did not exit normally`,
    );
    const output = stripVTControlCharacters(
      `${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
    if (output.length > 0) log(output);
    return { status: result.status, output };
  };
  try {
    writeFiles(fixture, {
      'package.json': { private: true, packageManager: 'pnpm@12.31.0' },
    });
    assert.equal(
      run(pnpm, ['--version'], fixture).output.trim(),
      '12.31.0',
      'pinned pnpm toolchain required',
    );
    const sourceArchiveBytes = Buffer.from(
      await fetchBytes(input.upstream.request),
    );
    assert.equal(
      authenticateArchive(identity, sourceArchiveBytes).authentication.scheme,
      'npm-registry-ecdsa-sha256+sha512',
    );
    const original = inspectSupportTarball(sourceArchiveBytes);
    assert.equal(original.packageJson.name, name);
    assert.equal(original.packageJson.version, input.version);
    const licenseBytes = original.fileContents.get(input.upstream.licensePath);
    assert(Buffer.isBuffer(licenseBytes), 'npm license required');
    assert.equal(protocol.sha256(licenseBytes), input.upstream.licenseSha256);
    const corrected = reconstruct(
      original,
      patch,
      path.join(temporary, 'corrected'),
    );
    const archive = payload ?? corrected.archive;
    if (payload !== undefined) {
      // The caller authenticates the compressed asset. Reconstruction compares
      // the canonical tar bytes, since gzip encoding varies by host.
      const options = { maxOutputLength: 128 * 1024 * 1024 };
      assert(
        gunzipSync(payload, options).equals(
          gunzipSync(corrected.archive, options),
        ),
        'actual payload differs from exact reconstruction',
      );
    }
    const archivePath = path.join(temporary, `${name}-corrected.tgz`);
    fs.writeFileSync(archivePath, archive);

    for (const [directory, files] of Object.entries(localPackages))
      writeFiles(path.join(fixture, directory), files);
    writeFiles(fixture, {
      'package.json': {
        private: true,
        type: 'module',
        packageManager: 'pnpm@12.31.0',
        dependencies: {
          ...fixtureDependencies,
          [name]: `file:${archivePath}`,
          'dts-outer': 'file:./dts-outer',
        },
      },
      'pnpm-workspace.yaml':
        'packages: []\nminimumReleaseAge: 0\nstrictPeerDependencies: true\nautoInstallPeers: false\npackageImportMethod: clone-or-copy\n',
    });
    const install = run(
      pnpm,
      [
        'install',
        '--ignore-scripts',
        '--no-frozen-lockfile',
        '--store-dir',
        store,
      ],
      fixture,
    );
    assert.equal(install.status, 0, install.output);

    // Raw control is Rslib's own registry dependency; the corrected plugin is
    // the fixture's direct archive dependency. Both are byte-authenticated.
    const fixtureRequire = createRequire(path.join(fixture, 'package.json'));
    const rslibManifest = fs.realpathSync(
      fixtureRequire.resolve('@rslib/core/package.json'),
    );
    assert.equal(
      JSON.parse(fs.readFileSync(rslibManifest, 'utf8')).version,
      fixtureDependencies['@rslib/core'],
    );
    const rslibRequire = createRequire(rslibManifest);
    assert.equal(
      fs.realpathSync(rslibRequire.resolve('@rsbuild/core')),
      fs.realpathSync(fixtureRequire.resolve('@rsbuild/core')),
      'corrected plugin peer must be the Rsbuild instance Rslib uses',
    );
    const plugins = {
      raw: fs.realpathSync(rslibRequire.resolve(name)),
      corrected: fs.realpathSync(fixtureRequire.resolve(name)),
    };
    /** @param {string} entry */
    const packageDirectory = entry => path.resolve(entry, '../..');
    assert.notEqual(
      packageDirectory(plugins.raw),
      packageDirectory(plugins.corrected),
    );
    assert.deepEqual(
      installedDigests(packageDirectory(plugins.raw)),
      digests(original.fileContents),
      'installed raw plugin differs from authenticated npm source',
    );
    assert.deepEqual(
      installedDigests(packageDirectory(plugins.corrected)),
      digests(corrected.files),
      'installed corrected plugin differs from its archive',
    );

    const adapter = await nativeAdapter({
      fixture,
      directory: path.join(temporary, 'adapter'),
      run,
      env: environment,
    });
    /**
     * @param {keyof typeof plugins} plugin
     * @param {keyof typeof cases} caseName
     */
    const build = (plugin, caseName) => {
      const app = path.join(fixture, 'cases', caseName);
      fs.rmSync(app, { recursive: true, force: true });
      writeFiles(app, {
        'package.json': {
          name: `dts-${caseName}`,
          private: true,
          type: 'module',
        },
        'tsconfig.json': {
          compilerOptions: {
            declaration: true,
            module: 'nodenext',
            moduleResolution: 'nodenext',
            target: 'es2022',
            strict: true,
            types: [],
            rootDir: 'src',
          },
          include: ['src'],
        },
        'src/index.ts': cases[caseName],
      });
      const result = run(
        node,
        [
          fileURLToPath(new URL('./dts-plugin-build.mjs', import.meta.url)),
          fixture,
          plugins[plugin],
          adapter.typescriptPath,
          app,
        ],
        app,
      );
      const emitted = path.join(app, 'dist/types/index.d.ts');
      return {
        ...result,
        app,
        declaration: fs.existsSync(emitted)
          ? fs.readFileSync(emitted, 'utf8')
          : null,
      };
    };

    const raw = build('raw', 'declaration');
    assert.notEqual(raw.status, 0, 'registry plugin must fail on TS 7.1');
    assert.match(raw.output, /typescript\/sync/u);
    assert.equal(raw.declaration, null);

    const emitted = build('corrected', 'declaration');
    assert.equal(emitted.status, 0, emitted.output);
    assert.equal(
      emitted.declaration,
      'export declare const greet: (name: string) => string;\n',
    );

    const compilerError = build('corrected', 'compiler-error');
    assert.notEqual(compilerError.status, 0, 'compiler errors must abort');
    assert.match(
      compilerError.output,
      /error TS2322: Type 'string' is not assignable to type 'number'/u,
    );

    const emitOnly = build('corrected', 'emit-only');
    const check = run(
      adapter.executable,
      ['-p', 'tsconfig.json', '--noEmit', '--declaration', 'false'],
      emitOnly.app,
      { ...environment, TSRS_CHECKER_ASSIGNMENT: 'go' },
    );
    assert.equal(check.status, 0, 'emit-only fixture must type-check');
    assert.notEqual(emitOnly.status, 0, 'declaration diagnostics must abort');
    assert.match(
      emitOnly.output,
      /error TS2883: The inferred type of 'value' cannot be named [^\n]*dts-inner/u,
    );
    log(
      `PASS ${name}@${input.version}: authenticated npm source, exact patch, raw typescript/sync failure, corrected ${payload !== undefined ? 'transported' : 'reconstructed'} declarations and diagnostics`,
    );
    return {
      sourceArchiveBytes,
      builtPatchBytes: patch,
      licenseBytes,
    };
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
