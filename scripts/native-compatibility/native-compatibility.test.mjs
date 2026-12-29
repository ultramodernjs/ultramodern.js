import assert from 'node:assert/strict';
import childProcess, {
  execFileSync,
  spawn,
  spawnSync,
} from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import processKit from '../lib/process-kit.js';
import {
  assertConsumerLockfile,
  assertInstalledConsumer,
  createNativeConsumer,
  packedOverrides,
  readNativeErrorBody,
  upstreamDependencies,
} from './consumer.mjs';
import { compatibilityCommand } from './run-native-compatibility.mjs';

/** @param {(root: string) => void} callback */
const ownedDirectory = callback => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'native-compatibility-test-'),
  );
  try {
    return callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

/** @param {import("node:test").TestContext} t @param {(cwd: string) => void} install @param {() => void} [guardian] */
function consumerFixture(t, install, guardian) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'native-consumer-')),
  );
  const previous = process.env['MODERN_TEST_PACKAGE_MANIFEST'];
  const manifest = path.join(root, 'packed.json');
  fs.writeFileSync(manifest, JSON.stringify(packedAliasCohort(root)));
  process.env['MODERN_TEST_PACKAGE_MANIFEST'] = manifest;
  const execute = childProcess.execFileSync;
  const command = t.mock.method(
    childProcess,
    'execFileSync',
    /** @param {string} file @param {string[]} args @param {childProcess.ExecFileSyncOptions} options */
    (file, args, options) => {
      if (file === 'pnpm') {
        assert.ok(typeof options.cwd === 'string');
        return install(options.cwd);
      }
      if (
        file ===
        (process.env['DISK_GUARDIAN_ARTIFACTS'] ?? 'disk-guardian-artifacts')
      )
        return guardian?.();
      return execute(file, args, options);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    command.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined)
      delete process.env['MODERN_TEST_PACKAGE_MANIFEST'];
    else process.env['MODERN_TEST_PACKAGE_MANIFEST'] = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('native installs select the supported compilers and preserve diagnostics on failure', t => {
  const timeout = Object.assign(new Error('pnpm ETIMEDOUT'), {
    stdout: 'Resolving dependencies',
    stderr: 'Registry stalled',
  });
  /** @type {{appDir?: string, manifest?: {devDependencies: Record<string, string>}}} */
  const observed = {};
  const root = consumerFixture(t, cwd => {
    observed.appDir = cwd;
    observed.manifest = JSON.parse(
      fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'),
    );
    throw timeout;
  });
  const previous = process.env['RUNNER_TEMP'];
  const existing = fs.readdirSync(root);
  try {
    /** @type {Parameters<typeof createNativeConsumer>[0][]} */
    const targets = ['upstream', 'fork'];
    for (const target of targets) {
      process.env['RUNNER_TEMP'] = target === 'fork' ? 'invalid' : root;
      const options = target === 'fork' ? { tempDir: root } : undefined;
      assert.throws(
        () => createNativeConsumer(target, options),
        error => {
          assert.ok(error instanceof Error);
          assert.ok(observed.appDir);
          assert.equal(error.cause, timeout);
          assert.ok(
            error.message.includes(`Native ${target} consumer install failed`),
          );
          assert.ok(error.message.includes(observed.appDir));
          assert.match(error.message, /ETIMEDOUT/);
          assert.match(error.message, /Resolving dependencies/);
          assert.match(error.message, /Registry stalled/);
          return true;
        },
      );
      const { appDir, manifest } = observed;
      assert.ok(appDir && manifest);
      assert.equal(path.dirname(path.dirname(appDir)), root);
      assert.deepEqual(fs.readdirSync(root), existing);
      if (target === 'upstream') {
        assert.deepEqual(manifest.devDependencies, {
          typescript: '5.9.3',
          '@typescript/native-preview': '7.0.0-dev.20260707.2',
        });
      } else {
        assert.deepEqual(manifest.devDependencies, {
          typescript: JSON.parse(
            fs.readFileSync(
              new URL('../../package.json', import.meta.url),
              'utf8',
            ),
          ).devDependencies.typescript,
        });
      }
    }
  } finally {
    if (previous === undefined) delete process.env['RUNNER_TEMP'];
    else process.env['RUNNER_TEMP'] = previous;
  }
});

test('artifact registration recovers from lock contention but rejects ownership errors', {
  skip: process.platform !== 'darwin',
}, t => {
  /** @param {string} reason */
  const failure = reason =>
    Object.assign(new Error('registration failed'), {
      status: 1,
      stdout: JSON.stringify({ status: 'failed', reason }),
    });
  const errors = [
    failure('another maintenance operation holds the lock'),
    failure('owner or identity mismatch'),
  ];
  const root = consumerFixture(
    t,
    () => assert.fail('unregistered install'),
    () => {
      throw errors.shift() ?? new Error('registration unexpectedly continued');
    },
  );
  const existing = fs.readdirSync(root);
  assert.throws(
    () => createNativeConsumer('fork', { tempDir: root }),
    /owner or identity mismatch/,
  );
  assert.deepEqual(fs.readdirSync(root), existing);
});

/** @param {import("node:test").TestContext} t */
function buildFixture(t) {
  const root = consumerFixture(t, cwd => {
    fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), 'packages: {}\n');
    for (const name of Object.keys(upstreamDependencies())) {
      const dir = path.join(cwd, 'node_modules', name);
      fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name, main: 'dist/index.js' }),
      );
      fs.writeFileSync(path.join(dir, 'dist/index.js'), '');
    }
  });
  return createNativeConsumer('fork', { tempDir: root });
}

test('native builds stop descendants after the CLI exits on success and failure', {
  skip: process.platform === 'win32',
  timeout: 10_000,
}, async t => {
  const consumer = buildFixture(t);
  const bin = path.join(
    consumer.appDir,
    'node_modules/@modern-js/app-tools/bin',
  );
  fs.mkdirSync(bin);
  const pidFile = path.join(consumer.appDir, 'descendant.pid');
  try {
    for (const exitCode of [0, 19]) {
      fs.writeFileSync(
        path.join(bin, 'modern.js'),
        `
const { spawn } = require('node:child_process');
const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
descendant.stdout.once('data', () => {
  require('node:fs').writeFileSync('descendant.pid', String(descendant.pid));
  process.exit(${exitCode});
});`,
      );
      if (exitCode === 0) await consumer.build('string');
      else await assert.rejects(consumer.build('string'), /build failed: 19/);
      const descendantPid = Number(fs.readFileSync(pidFile, 'utf8'));
      fs.unlinkSync(pidFile);
      try {
        const deadline = performance.now() + 1000;
        let state;
        do {
          state = spawnSync(
            'ps',
            ['-o', 'stat=', '-p', String(descendantPid)],
            {
              encoding: 'utf8',
            },
          ).stdout.trim();
          if (state === '' || state.startsWith('Z')) break;
          await processKit.sleep(10);
        } while (performance.now() < deadline);
        assert.ok(
          state === '' || state.startsWith('Z'),
          'Native build descendant is alive',
        );
      } catch (error) {
        process.kill(descendantPid, 'SIGKILL');
        throw error;
      }
    }
  } finally {
    await consumer.cleanup();
  }
});

test('a failed build and failed shutdown report both errors and defer workspace deletion', {
  skip: process.platform === 'win32',
}, async t => {
  const consumer = buildFixture(t);
  const bin = path.join(
    consumer.appDir,
    'node_modules/@modern-js/app-tools/bin',
  );
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'modern.js'), 'process.exit(19);');
  const denied = new Error('Cannot stop native child');
  const kill = t.mock.method(process, 'kill', () => {
    throw denied;
  });
  try {
    await assert.rejects(consumer.build('string'), error => {
      assert.ok(error instanceof AggregateError);
      assert.ok(error.errors.includes(denied));
      assert.ok(
        error.errors.some(cause => /build failed: 19/.test(cause.message)),
      );
      return true;
    });
    await assert.rejects(consumer.cleanup(), AggregateError);
    assert.ok(fs.existsSync(consumer.root));
  } finally {
    kill.mock.restore();
    await consumer.cleanup();
  }
  assert.ok(!fs.existsSync(consumer.root));
});

test('non-ending HTTP error diagnostics return partial text even if cancellation stalls', {
  timeout: 1000,
}, async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('Native loader failed'));
      },
      cancel() {
        cancelled = true;
        return new Promise(() => {});
      },
    }),
    { status: 500 },
  );
  const controller = new AbortController();
  const body = await readNativeErrorBody(response, controller, {
    timeoutMs: 20,
  });
  assert.match(body, /^Native loader failed\n\[Diagnostic body timed out/);
  assert.equal(controller.signal.aborted, true);
  assert.ok(response.body);
  assert.equal(response.body.locked, false);
  assert.equal(cancelled, true);
});

test('oversized HTTP error diagnostics cancel the remaining body at the byte cap', {
  timeout: 1000,
}, async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('Native loader failed'));
      },
      cancel() {
        cancelled = true;
      },
    }),
    { status: 500 },
  );
  const controller = new AbortController();
  assert.equal(
    await readNativeErrorBody(response, controller, { maxBytes: 6 }),
    'Native\n[Diagnostic body truncated at 6 bytes]',
  );
  assert.equal(controller.signal.aborted, true);
  assert.ok(response.body);
  assert.equal(response.body.locked, false);
  assert.equal(cancelled, true);
});

test('HTTP error diagnostics retain text when a later body read fails', async () => {
  let reads = 0;
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        if (reads++ === 0)
          controller.enqueue(new TextEncoder().encode('Native loader failed'));
        else controller.error(new Error('socket closed'));
      },
    }),
    { status: 500 },
  );
  const controller = new AbortController();
  assert.equal(
    await readNativeErrorBody(response, controller),
    'Native loader failed\n[Diagnostic body read failed: socket closed]',
  );
  assert.equal(controller.signal.aborted, true);
  assert.ok(response.body);
  assert.equal(response.body.locked, false);
});

test('audited upstream packages resolve to the published baseline', () => {
  assert.deepEqual(upstreamDependencies(), {
    '@modern-js/app-tools': '3.8.2',
    '@modern-js/runtime': '3.8.2',
    '@modern-js/plugin-bff': '3.8.2',
    '@modern-js/server-runtime': '3.8.2',
  });
  assert.throws(() => upstreamDependencies(() => 'different-commit'));
});

/** @typedef {{name:string, version:string, dependencies?: Record<string,string>}} FixturePackage */
/** @param {string} root @param {FixturePackage} packageJson @param {string} marker */
function packFixture(root, packageJson, marker) {
  const source = fs.mkdtempSync(path.join(root, 'source-'));
  fs.mkdirSync(path.join(source, 'package'));
  fs.writeFileSync(
    path.join(source, 'package/package.json'),
    JSON.stringify({ main: 'index.js', ...packageJson }),
  );
  fs.writeFileSync(
    path.join(source, 'package/index.js'),
    `module.exports = ${JSON.stringify(marker)};\n`,
  );
  const tarball = `${source}.tgz`;
  execFileSync('tar', ['-czf', tarball, '-C', source, 'package'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const bytes = fs.readFileSync(tarball);
  return {
    tarball,
    version: packageJson.version,
    integrity: createHash('sha256').update(bytes).digest('hex'),
    bytes,
  };
}

const aliasEdge = 'npm:@bleedingdev/mf-runtime@2.9.5';

/** @param {string} root */
function packedAliasCohort(root) {
  /** @param {FixturePackage} packageJson */
  const supplied = packageJson => packFixture(root, packageJson, 'supplied');
  return {
    packages: Object.fromEntries(
      [
        '@modern-js/app-tools',
        '@modern-js/runtime',
        '@modern-js/plugin-bff',
        '@modern-js/server-runtime',
      ].map(name => [
        name,
        supplied({
          name,
          version: '3.8.2',
          ...(name === '@modern-js/runtime' && {
            dependencies: {
              '@module-federation/runtime': aliasEdge,
              '@bleedingdev/renderer': '1.0.0',
            },
          }),
        }),
      ]),
    ),
    sidecars: {
      '@bleedingdev/mf-runtime': supplied({
        name: '@bleedingdev/mf-runtime',
        version: '2.9.5',
      }),
      '@bleedingdev/renderer': supplied({
        name: '@bleedingdev/renderer',
        version: '1.0.0',
      }),
    },
  };
}

test('packed consumers reject mismatched sidecars, substituted packages and changed tarballs', () =>
  ownedDirectory(root => {
    const manifest = packedAliasCohort(root);
    const { packages, sidecars } = manifest;
    const appTools = packages['@modern-js/app-tools'];
    assert.ok(appTools);
    assert.throws(
      () =>
        packedOverrides({
          ...manifest,
          sidecars: {
            ...sidecars,
            '@bleedingdev/mf-runtime': {
              ...sidecars['@bleedingdev/mf-runtime'],
              version: '2.9.4',
            },
          },
        }),
      /Missing packed sidecar: @bleedingdev\/mf-runtime@2\.9\.5/,
    );
    assert.throws(
      () =>
        packedOverrides({
          ...manifest,
          packages: {
            ...packages,
            '@modern-js/runtime': appTools,
          },
        }),
      /Packed identity/,
    );
    assert.ok(packages['@modern-js/runtime']);
    fs.appendFileSync(packages['@modern-js/runtime'].tarball, 'changed');
    assert.throws(
      () => packedOverrides(manifest),
      /Packed prerequisite changed after preparation: @modern-js\/runtime/,
    );
  }));

/** @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} env */
async function runFixturePnpm(args, cwd, env) {
  const child = spawn('pnpm', args, { cwd, env, stdio: 'pipe' });
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
  });
  child.stderr.on('data', chunk => {
    output += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0, `pnpm ${args.join(' ')}\n${output}`);
}

test('real pnpm installs exactly the packed alias closure, normally and frozen', async () => {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'native-compatibility-pnpm-')),
  );
  const servers = [];
  try {
    const manifest = packedAliasCohort(root);
    // Same alias name, foreign version, foreign alias and upstream identity,
    // each declared outside the packed closure.
    const foreign = {
      'foreign-version': {
        '@module-federation/runtime': 'npm:@bleedingdev/mf-runtime@2.9.4',
      },
      'foreign-alias': {
        '@module-federation/runtime': aliasEdge,
        'mf-alias': aliasEdge,
      },
      'upstream-parent': { '@module-federation/runtime': '2.9.5' },
    };
    /** @type {Record<string, string[]>} */
    const registryPackages = {
      '@bleedingdev/mf-runtime': ['2.9.4', '2.9.5'],
      '@module-federation/runtime': ['2.9.5'],
    };
    /** @type {Record<string, Buffer>} */
    const published = {};
    for (const [name, versions] of Object.entries(registryPackages)) {
      for (const version of versions) {
        published[`${name}@${version}`] = packFixture(
          root,
          { name, version },
          'registry',
        ).bytes;
      }
    }
    const server = http.createServer((request, response) => {
      assert.ok(request.url);
      const pathname = decodeURIComponent(request.url.slice(1));
      const tarball = published[pathname.replace(/^tarballs\//u, '')];
      if (tarball !== undefined) {
        response.writeHead(200).end(tarball);
        return;
      }
      const versions = registryPackages[pathname];
      if (versions === undefined) {
        response.writeHead(404).end('{}');
        return;
      }
      const time = '2020-01-01T00:00:00.000Z';
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          name: pathname,
          'dist-tags': { latest: versions.at(-1) },
          time: Object.fromEntries(versions.map(version => [version, time])),
          versions: Object.fromEntries(
            versions.map(version => {
              const bytes = published[`${pathname}@${version}`];
              assert.ok(bytes);
              return [
                version,
                {
                  name: pathname,
                  version,
                  main: 'index.js',
                  dist: {
                    tarball: `${registryUrl}tarballs/${pathname}@${version}`,
                    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
                  },
                },
              ];
            }),
          ),
        }),
      );
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address !== 'string');
    const registryUrl = `http://127.0.0.1:${address.port}/`;
    const appDir = path.join(root, 'app');
    fs.mkdirSync(appDir);
    const overrides = packedOverrides(manifest);
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'alias-closure-consumer',
        private: true,
        dependencies: {
          '@modern-js/runtime': overrides['@modern-js/runtime'],
          ...Object.fromEntries(
            Object.entries(foreign).map(([name, dependencies]) => [
              name,
              `file:${packFixture(root, { name, version: '1.0.0', dependencies }, name).tarball}`,
            ]),
          ),
        },
      }),
    );
    fs.writeFileSync(
      path.join(appDir, 'pnpm-workspace.yaml'),
      JSON.stringify({
        packages: [],
        packageImportMethod: 'clone-or-copy',
        storeDir: path.join(root, 'store'),
        cacheDir: path.join(root, 'cache'),
        overrides,
      }),
    );
    fs.writeFileSync(
      path.join(appDir, '.npmrc'),
      `registry=${registryUrl}\n@bleedingdev:registry=${registryUrl}\n`,
    );
    const userConfig = path.join(root, 'user.npmrc');
    fs.writeFileSync(userConfig, '');
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !/^(npm_config_|pnpm_config_)/iu.test(key),
        ),
      ),
      npm_config_userconfig: userConfig,
      CI: 'true',
      NODE_PATH: '',
    };
    /** @param {string} parent @param {string} dependency */
    const resolved = (parent, dependency) => {
      const parentDir = fs.realpathSync.native(
        path.join(appDir, 'node_modules', parent),
      );
      const manifestFile = fs.realpathSync.native(
        createRequire(path.join(parentDir, 'package.json')).resolve(
          `${dependency}/package.json`,
        ),
      );
      assert.ok(manifestFile.startsWith(`${appDir}${path.sep}`));
      const { name, version } = JSON.parse(
        fs.readFileSync(manifestFile, 'utf8'),
      );
      const match = fs
        .readFileSync(path.join(path.dirname(manifestFile), 'index.js'), 'utf8')
        .match(/"(\w+)"/u);
      assert.ok(match);
      const marker = match[1];
      return `${name}@${version}:${marker}`;
    };
    const assertClosure = () => {
      assert.deepEqual(
        {
          packedAlias: resolved(
            '@modern-js/runtime',
            '@module-federation/runtime',
          ),
          packedDirect: resolved('@modern-js/runtime', '@bleedingdev/renderer'),
          foreignVersion: resolved(
            'foreign-version',
            '@module-federation/runtime',
          ),
          foreignParent: resolved(
            'foreign-alias',
            '@module-federation/runtime',
          ),
          foreignAlias: resolved('foreign-alias', 'mf-alias'),
          upstream: resolved('upstream-parent', '@module-federation/runtime'),
        },
        {
          packedAlias: '@bleedingdev/mf-runtime@2.9.5:supplied',
          packedDirect: '@bleedingdev/renderer@1.0.0:supplied',
          foreignVersion: '@bleedingdev/mf-runtime@2.9.4:registry',
          foreignParent: '@bleedingdev/mf-runtime@2.9.5:registry',
          foreignAlias: '@bleedingdev/mf-runtime@2.9.5:registry',
          upstream: '@module-federation/runtime@2.9.5:registry',
        },
      );
    };
    await runFixturePnpm(['install', '--no-frozen-lockfile'], appDir, env);
    assertClosure();
    fs.rmSync(path.join(appDir, 'node_modules'), {
      recursive: true,
      force: true,
    });
    await runFixturePnpm(['install', '--frozen-lockfile'], appDir, env);
    assertClosure();
  } finally {
    await Promise.all(
      servers.map(server => new Promise(resolve => server.close(resolve))),
    );
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('upstream consumer rejects fork artifacts and framework source links', () =>
  ownedDirectory(root => {
    const appDir = path.join(root, 'app');
    const dependency = path.join(appDir, 'node_modules/@modern-js/runtime');
    fs.mkdirSync(dependency, { recursive: true });
    fs.writeFileSync(
      path.join(dependency, 'package.json'),
      JSON.stringify({ name: '@modern-js/runtime', version: '3.8.2' }),
    );
    fs.writeFileSync(
      path.join(appDir, 'pnpm-lock.yaml'),
      'packages:\n  "@bleedingdev/renderer@1.0.0": {}\n',
    );
    assert.throws(
      () =>
        assertInstalledConsumer(appDir, 'upstream', {
          '@modern-js/runtime': '3.8.2',
        }),
      /must not consume fork/,
    );
    fs.writeFileSync(path.join(appDir, 'pnpm-lock.yaml'), 'packages: {}\n');
    fs.writeFileSync(
      path.join(dependency, 'package.json'),
      JSON.stringify({
        name: '@modern-js/runtime',
        version: '3.8.2',
        dependencies: { renderer: 'workspace:*' },
      }),
    );
    assert.throws(
      () =>
        assertInstalledConsumer(appDir, 'upstream', {
          '@modern-js/runtime': '3.8.2',
        }),
      /leaked workspace protocol/,
    );
  }));

test('lockfile provenance checks dependency references, not settings key suffixes', () => {
  const published = [
    'lockfileVersion: "9.0"',
    'settings:',
    '  excludeLinksFromLockfile: false',
    'importers:',
    '  .:',
    '    dependencies:',
    '      "@modern-js/runtime":',
    '        specifier: 3.8.2',
    '        version: 3.8.2',
    'packages:',
    '  "@modern-js/runtime@3.8.2":',
    '    resolution: {integrity: sha512-published}',
  ].join('\n');
  assert.doesNotThrow(() => assertConsumerLockfile(published, 'upstream'));
  for (const protocol of ['file:', 'link:', 'workspace:']) {
    assert.throws(
      () =>
        assertConsumerLockfile(
          published.replace(
            'specifier: 3.8.2',
            `specifier: ${protocol}../runtime`,
          ),
          'upstream',
        ),
      /must use published/,
    );
  }
  assert.throws(
    () =>
      assertConsumerLockfile(
        published.replace(
          '@modern-js/runtime@3.8.2',
          '@modern-js/runtime@file:runtime.tgz',
        ),
        'upstream',
      ),
    /must use published/,
  );
  assert.throws(
    () =>
      assertConsumerLockfile(
        'packages:\n  "@bleedingdev/renderer@3.8.2": {}\n',
        'fork',
      ),
    /must come from this build/,
  );
  assert.doesNotThrow(() =>
    assertConsumerLockfile(
      'packages:\n  "@bleedingdev/renderer@file:renderer.tgz": {}\n',
      'fork',
    ),
  );
});

test('default acceptance runs native baseline, plain TanStack, RSC and federation', () => {
  const command = compatibilityCommand(['--prepared']);
  assert.ok(command.args.includes('--prepared'));
  assert.ok(
    command.args.includes('integration/native-compatibility/upstream.test.ts'),
  );
  assert.ok(
    command.args.includes('integration/native-compatibility/fork.test.ts'),
  );
  assert.ok(
    command.args.includes('integration/routes-tanstack-mf/test/index.test.ts'),
  );
  assert.ok(
    command.args.includes('integration/routes-tanstack/tests/index.test.ts'),
  );
  assert.ok(
    command.args.includes(
      'integration/routes-tanstack-rsc/tests/index.test.ts',
    ),
  );
  assert.equal(command.env.NATIVE_COMPATIBILITY_TARGET, 'all');
  for (const target of ['upstream', 'fork']) {
    const selected = compatibilityCommand([
      '--prepared',
      '--native-only',
      '--target',
      target,
    ]);
    assert.deepEqual(
      selected.args.filter(argument => argument.endsWith('.test.ts')),
      [`integration/native-compatibility/${target}.test.ts`],
    );
    assert.equal(selected.env.NATIVE_COMPATIBILITY_TARGET, target);
  }
  assert.throws(() => compatibilityCommand(['--target', 'latest']), /--target/);
});

test('acceptance subprocess failure is the runner exit status', () =>
  ownedDirectory(root => {
    if (process.platform === 'win32') return;
    const pnpm = path.join(root, 'pnpm');
    fs.writeFileSync(pnpm, '#!/bin/sh\nexit 23\n', { mode: 0o755 });
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL('./run-native-compatibility.mjs', import.meta.url),
        ),
        '--target',
        'upstream',
      ],
      {
        env: {
          ...process.env,
          PATH: `${root}${path.delimiter}${process.env['PATH'] ?? ''}`,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 23, result.stderr);
  }));
