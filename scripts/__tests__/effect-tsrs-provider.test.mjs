import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const compilerRoot = new URL(
  '../../packages/solutions/app-tools-extensions/compiler/',
  import.meta.url,
);
const source = JSON.parse(readFileSync(new URL('source.json', compilerRoot)));
const { baseVersion: effectVersion } = source.effect;
const { version: tsrsVersion } = source.tsrs;
const { version: typescriptVersion, sourceCommit: typescriptCommit } =
  source.typescript;

function fixture(t) {
  assert.ok(process.env.OWNED_TEMP_DIR, 'Run through owned-temp-dir --run');
  const root = realpathSync(
    mkdtempSync(path.join(process.env.OWNED_TEMP_DIR, 'script-provider-')),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const variable of ['EFFECT_TSGO_BIN', 'TSRS_BINARY']) {
    const previous = process.env[variable];
    delete process.env[variable];
    t.after(() => {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    });
  }
  const write = (file, content, mode = 0o644) => {
    const absolute = path.join(root, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, { mode });
    return absolute;
  };
  const owner = 'packages/solutions/app-tools-extensions/compiler';
  for (const file of ['resolve.cjs', 'source.json', 'effect-tsrs.patch'])
    write(`${owner}/${file}`, readFileSync(new URL(file, compilerRoot)));
  for (const file of ['compiler.cjs', 'version.cjs'])
    write(
      `scripts/tsrs-dts/${file}`,
      readFileSync(new URL(`../tsrs-dts/${file}`, import.meta.url)),
    );
  const require = createRequire(path.join(root, 'consumer.cjs'));
  const providerFile = path.join(root, 'scripts/tsrs-dts/compiler.cjs');
  const target = `${process.platform}-${process.arch}`;
  const binary = `${target}/tsrs${process.platform === 'win32' ? '.exe' : ''}`;
  const payload = `${owner}/payload`;
  const manifest = {
    schemaVersion: 1,
    source: structuredClone(source),
    producer: {
      repository: 'ultramodernjs/ultramodern.js',
      workflow: 'effect-compiler-payload.yml',
      runId: '1',
      runAttempt: '1',
      sourceCommit: 'a'.repeat(40),
    },
    targets: {},
  };
  return {
    root,
    write,
    require,
    providerFile,
    manifest,
    provider: () => require(providerFile),
    executable: path.join(root, payload, binary),
    saveManifest: () =>
      write(`${payload}/manifest.json`, JSON.stringify(manifest)),
    stage() {
      assert.ok(
        source.targets.includes(target),
        'Fixture requires an owned target',
      );
      const files = [
        binary,
        `${target}/lib.d.ts`,
        ...[
          'LICENSE-Effect',
          'LICENSE-tsrs',
          'LICENSE-TypeScript',
          'THIRD-PARTY-NOTICES',
        ].map(name => `${target}/notices/${name}`),
      ].map(file => {
        const bytes = Buffer.from(`owned test inventory: ${file}\n`);
        write(`${payload}/${file}`, bytes, file === binary ? 0o755 : 0o644);
        return {
          path: file,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          executable: file === binary,
        };
      });
      manifest.targets[target] = { executable: binary, files };
      this.saveManifest();
      for (const [name, metadata] of Object.entries({
        '@effect/tsgo': { name: '@effect/tsgo', version: effectVersion },
        tsrs: {
          name: 'tsrs',
          version: tsrsVersion,
          tsrs: { typescriptVersion, typescriptCommit },
          optionalDependencies: {
            [`@tsrs/${target}${process.platform === 'linux' ? '-gnu' : ''}`]:
              tsrsVersion,
          },
        },
      }))
        write(`node_modules/${name}/package.json`, JSON.stringify(metadata));
    },
  };
}

test('metadata-only imports report exact owned TypeScript without a staged payload', t => {
  const f = fixture(t);
  const provider = f.provider();
  assert.equal(provider.distribution, source.distribution);
  assert.equal(provider.effectVersion, effectVersion);
  assert.equal(provider.tsrsVersion, tsrsVersion);
  assert.equal(provider.typescriptVersion, '7.1.1-rc');
  assert.equal(provider.typescriptCommit, typescriptCommit);
  assert.equal(
    f.require(path.join(f.root, 'scripts/tsrs-dts/version.cjs')).version,
    '7.1.1-rc',
  );
  assert.throws(
    () => provider.getExePath(),
    /Repository-owned Effect tsrs payload required/,
  );
});

test('launcher rejects an unstaged payload before running the requested command', t => {
  const f = fixture(t);
  const launcher = f.write(
    'scripts/with-effect-tsrs.mjs',
    readFileSync(new URL('../with-effect-tsrs.mjs', import.meta.url)),
  );
  const marker = 'REQUESTED_COMMAND_RAN';
  const result = spawnSync(
    process.execPath,
    [
      launcher,
      process.execPath,
      '-e',
      `console.log(${JSON.stringify(marker)})`,
    ],
    { encoding: 'utf8' },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Repository-owned Effect tsrs payload required/);
  assert.ok(!result.stdout.includes(marker));
});

test('provider resolves a digest-validated owned artifact without official native packages', t => {
  const f = fixture(t);
  f.stage();
  assert.equal(f.provider().getExePath(), f.executable);
});

test('unsupported owned targets never downgrade to an official compiler', t => {
  const f = fixture(t);
  f.stage();
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `
    Object.defineProperty(process, 'platform', { value: 'linux' });
    Object.defineProperty(process, 'arch', { value: 'riscv64' });
    require('node:assert/strict').throws(
      () => require(${JSON.stringify(f.providerFile)}).getExePath(),
      /Repository-owned Effect tsrs payload required/,
    );
  `,
    ],
    { encoding: 'utf8' },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('stale owned source and corrupt owned bytes fail at execution resolution', t => {
  const f = fixture(t);
  f.stage();
  f.manifest.source.typescript.sourceCommit = '0'.repeat(40);
  f.saveManifest();
  const provider = f.provider();
  assert.equal(provider.typescriptVersion, typescriptVersion);
  assert.throws(
    () => provider.getExePath(),
    /manifest does not match the exact source.json contract/,
  );
  f.manifest.source = structuredClone(source);
  f.saveManifest();
  writeFileSync(f.executable, 'changed owned artifact');
  assert.throws(() => provider.getExePath(), /size or SHA-256 mismatch/);
});

test('wrong installed Effect identity cannot borrow owned compiler bytes', t => {
  const f = fixture(t);
  f.stage();
  f.write(
    'node_modules/@effect/tsgo/package.json',
    JSON.stringify({
      name: '@effect/tsgo',
      version: '0.70.0',
    }),
  );
  assert.throws(
    () => f.provider().getExePath(),
    /installed Effect\/tsrs identity does not match source.json/,
  );
});

for (const variable of ['EFFECT_TSGO_BIN', 'TSRS_BINARY']) {
  test(`${variable} cannot bypass a missing payload or owned digest validation`, t => {
    const f = fixture(t);
    process.env[variable] = process.execPath;
    const provider = f.provider();
    assert.throws(
      () => provider.getExePath(),
      /Repository-owned Effect tsrs payload required/,
    );
    f.stage();
    assert.throws(
      () => provider.getExePath(),
      /executable override differs from verified owned compiler/,
    );
    const copy = f.write('copied-tsrs', readFileSync(f.executable), 0o755);
    process.env[variable] = copy;
    assert.equal(provider.getExePath(), f.executable);
  });
}

test('launcher keeps exact Effect/tsrs/TypeScript stamp validation for owned selection', () => {
  const launcherSource = readFileSync(
    new URL('../with-effect-tsrs.mjs', import.meta.url),
    'utf8',
  )
    .replace(/^import .+;\n/gm, '')
    .replaceAll(
      'import.meta.url',
      JSON.stringify('file:///fixture/scripts/with-effect-tsrs.mjs'),
    );
  const good = `Version ${typescriptVersion}+effect-tsgo.${effectVersion} (tsrs ${tsrsVersion}, microsoft/TypeScript@${typescriptCommit.slice(0, 12)})`;
  for (const [stamp, expectedStatus] of [
    [good, 0],
    [good.replace(effectVersion, '0.70.0'), 1],
    [good.replace(typescriptVersion, '7.0.2'), 1],
    [good.replace(tsrsVersion, '7.1.0-beta.tsrs2'), 1],
    [good.replace(typescriptCommit.slice(0, 12), '0'.repeat(12)), 1],
    [
      good.replace(
        typescriptCommit.slice(0, 12),
        typescriptCommit.slice(0, 11),
      ),
      1,
    ],
    ['Version 7.1.0-beta', 1],
  ]) {
    const calls = [];
    const finished = new Error('launcher exited');
    const executable = '/fixture/owned/tsrs';
    let status;
    assert.throws(
      () =>
        vm.runInNewContext(launcherSource, {
          compilerProvider: {
            getExePath: () => executable,
            effectVersion,
            tsrsVersion,
            typescriptCommit,
            typescriptVersion,
          },
          spawnSync: (file, args, options) => {
            calls.push({ file, args, options });
            return { status: 0, stdout: stamp };
          },
          dirname: path.dirname,
          join: path.join,
          fileURLToPath: value => new URL(value).pathname,
          console: { error() {} },
          process: {
            argv: [
              'node',
              '/fixture/scripts/with-effect-tsrs.mjs',
              '--version',
            ],
            env: {},
            platform: 'darwin',
            pid: 1,
            exit: value => {
              status = value;
              throw finished;
            },
          },
        }),
      error => error === finished,
    );
    assert.equal(status, expectedStatus);
    assert.equal(calls.length, expectedStatus === 0 ? 2 : 1);
    if (expectedStatus === 0)
      assert.equal(calls[1].options.env.EFFECT_TSGO_BIN, executable);
  }
});
