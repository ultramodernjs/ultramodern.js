// Consumer: standalone sidecar qualification, exact installation, and cleanup.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { sleep } = require('../../lib/process-kit.js');
const load = () => import('../qualify-sidecar-bundle.mjs');

/**
 * @typedef {{sdk?: boolean, redact?: boolean, aliasConsumer?: boolean}} FixtureOptions
 * @typedef {Parameters<typeof import('../qualify-sidecar-bundle.mjs').startSidecarRegistry>[0][number] & {packageJson: {version: string}}} FixturePackage
 * @param {import('node:test').TestContext} t
 * @param {FixtureOptions} [options]
 */
async function fixture(
  t,
  { sdk = false, redact = false, aliasConsumer = false } = {},
) {
  const { OWNED_TEMP_DIR } = process.env;
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(OWNED_TEMP_DIR ?? os.tmpdir(), 'sidecar-qualification-test-'),
    ),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { writeSidecarStagingManifest } = await import(
    '../lib/prepare-bleedingdev-packages/sidecars.mjs'
  );
  const { inspectNpmTarball, verifySidecarArtifacts } = await import(
    '../lib/prepare-bleedingdev-packages/release-artifacts.mjs'
  );
  const definitions = sdk
    ? [{ name: '@bleedingdev/mf-sdk', version: '2.9.5' }]
    : redact
      ? [{ name: '@bleedingdev/tanstack-redact', version: '0.3.5' }]
      : [
          { name: '@bleedingdev/braces', version: '3.0.4' },
          ...(aliasConsumer
            ? [
                {
                  name: '@bleedingdev/fixture-parent',
                  version: '1.0.0',
                  dependencies: { braces: 'npm:@bleedingdev/braces@3.0.4' },
                },
              ]
            : []),
        ];
  const staged = definitions.map(definition => {
    const id = definition.name.split('/')[1];
    assert.ok(id);
    const stagedDir = path.join(root, id);
    fs.mkdirSync(stagedDir);
    const packageJson = {
      ...definition,
      main: 'index.js',
      license: 'MIT',
      publishConfig: { access: 'public' },
    };
    fs.writeFileSync(
      path.join(stagedDir, 'package.json'),
      `${JSON.stringify(packageJson)}\n`,
    );
    fs.writeFileSync(
      path.join(stagedDir, 'index.js'),
      `module.exports = ${JSON.stringify(id)};\n`,
    );
    return {
      ...definition,
      root: `packages/sidecar/${id}`,
      stagedDir,
      packageJson,
    };
  });
  const output = path.join(root, 'bundle');
  fs.mkdirSync(output);
  const stagingOptions = {
    command: execFileSync,
    publishBefore: '@bleedingdev/modern-js-utils',
  };
  const { descriptor } = writeSidecarStagingManifest(
    output,
    staged,
    stagingOptions,
  );
  /** @type {{packages: FixturePackage[]} | null} */
  const sidecars = verifySidecarArtifacts(output, descriptor);
  assert.ok(sidecars);
  const registryUrl = 'http://127.0.0.1:12345/';
  const served = new Set(sidecars.packages.map(item => item.name));
  /** @param {string} workspace */
  const install = workspace => {
    /** @type {{lockfileVersion:number, packages: Record<string,{version:string, integrity:string, resolved:string}>}} */
    const lock = { lockfileVersion: 3, packages: {} };
    /** @param {FixturePackage} item @param {string} relative */
    const copyPackage = (item, relative) => {
      const destination = path.join(workspace, relative);
      for (const [file, bytes] of inspectNpmTarball(item.bytes).fileContents) {
        fs.mkdirSync(path.dirname(path.join(destination, file)), {
          recursive: true,
        });
        fs.writeFileSync(path.join(destination, file), bytes);
      }
      lock.packages[relative] = {
        version: item.version,
        integrity: item.integrity,
        resolved: `${registryUrl}tarballs/${encodeURIComponent(item.name)}.tgz`,
      };
    };
    for (const item of sidecars.packages)
      copyPackage(item, `node_modules/${item.name}`);
    if (!sdk && !redact) {
      const braces = sidecars.packages[0];
      assert.ok(braces);
      copyPackage(braces, 'node_modules/braces');
    }
    fs.writeFileSync(
      path.join(workspace, 'package-lock.json'),
      JSON.stringify(lock),
    );
    return lock;
  };
  return { root, sidecars, registryUrl, served, install };
}

/** @param {import('node:test').TestContext} t @param {FixtureOptions} [options] */
async function installedFixture(t, options) {
  const f = await fixture(t, options);
  const workspace = path.join(f.root, 'consumer');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'package.json'), '{"private":true}\n');
  return { ...f, workspace, lock: f.install(workspace) };
}

test('read-only loopback registry serves only accepted metadata and snapshotted bytes', async t => {
  const f = await fixture(t);
  const { startSidecarRegistry } = await load();
  const item = f.sidecars.packages[0];
  assert.ok(item);
  const original = Buffer.from(item.bytes);
  const beforeStart = Date.now();
  const registry = await startSidecarRegistry(f.sidecars.packages);
  const afterStart = Date.now();
  t.after(() => registry.stop());
  const metadata = await fetch(
    new URL(encodeURIComponent(item.name), registry.registryUrl),
  ).then(response => response.json());
  assert.equal(metadata.versions[item.version].dist.integrity, item.integrity);
  assert.deepEqual(Object.keys(metadata.versions), [item.version]);
  const availableAt = metadata.time[item.version];
  assert.equal(new Date(availableAt).toISOString(), availableAt);
  assert.ok(Date.parse(availableAt) >= beforeStart);
  assert.ok(Date.parse(availableAt) <= afterStart);
  assert.deepEqual(metadata.time, {
    created: availableAt,
    modified: availableAt,
    [item.version]: availableAt,
  });
  item.bytes.fill(0);
  item.packageJson.version = '99.0.0';
  const response = await fetch(metadata.versions[item.version].dist.tarball);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(original));
  assert.deepEqual([...registry.servedTarballs], [item.name]);
  const again = await fetch(
    new URL(encodeURIComponent(item.name), registry.registryUrl),
  ).then(value => value.json());
  assert.equal(again.versions[item.version].version, item.version);
  assert.deepEqual(again.time, metadata.time);
  for (const route of [
    'braces',
    '@bleedingdev/unknown',
    'tarballs/unknown.tgz',
  ]) {
    assert.equal(
      (await fetch(new URL(route, registry.registryUrl))).status,
      404,
    );
  }
  assert.equal(
    (await fetch(registry.registryUrl, { method: 'PUT', body: '{}' })).status,
    405,
  );
});

test('packed installation checks real roots, all corrected alias edges, and payload bytes', async t => {
  const f = await installedFixture(t, { aliasConsumer: true });
  const { assertPackedSidecarInstall } = await load();
  assert.doesNotThrow(() =>
    assertPackedSidecarInstall(
      f.workspace,
      f.sidecars.packages,
      f.registryUrl,
      f.served,
    ),
  );
  fs.writeFileSync(
    path.join(f.workspace, 'node_modules/braces/index.js'),
    'module.exports = "different";\n',
  );
  assert.throws(
    () =>
      assertPackedSidecarInstall(
        f.workspace,
        f.sidecars.packages,
        f.registryUrl,
        f.served,
      ),
    /installed bytes drift/,
  );
});

test('lockfile cannot substitute npm history, a different version, or an unserved cache entry', async t => {
  const f = await installedFixture(t);
  const { assertPackedSidecarInstall } = await load();
  const relative = 'node_modules/@bleedingdev/braces';
  for (const replacement of [
    { resolved: 'https://registry.npmjs.org/braces/-/braces-3.0.3.tgz' },
    { version: '3.0.3' },
    { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` },
    { link: true },
  ]) {
    const lock = structuredClone(f.lock);
    const entry = lock.packages[relative];
    assert.ok(entry);
    Object.assign(entry, replacement);
    fs.writeFileSync(
      path.join(f.workspace, 'package-lock.json'),
      JSON.stringify(lock),
    );
    assert.throws(
      () =>
        assertPackedSidecarInstall(
          f.workspace,
          f.sidecars.packages,
          f.registryUrl,
          f.served,
        ),
      /local tarball|version drift|integrity drift|linked instead/,
    );
  }
  fs.writeFileSync(
    path.join(f.workspace, 'package-lock.json'),
    JSON.stringify(f.lock),
  );
  assert.throws(
    () =>
      assertPackedSidecarInstall(
        f.workspace,
        f.sidecars.packages,
        f.registryUrl,
        new Set(),
      ),
    /not fetched/,
  );
});

test('a corrected dependency must resolve the installed fork identity', async t => {
  const f = await installedFixture(t, { aliasConsumer: true });
  const { assertPackedSidecarInstall } = await load();
  const manifest = path.join(f.workspace, 'node_modules/braces/package.json');
  const value = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  value.name = 'braces';
  value.version = '3.0.3';
  fs.writeFileSync(manifest, JSON.stringify(value));
  assert.throws(
    () =>
      assertPackedSidecarInstall(
        f.workspace,
        f.sidecars.packages,
        f.registryUrl,
        f.served,
      ),
    /did not resolve to @bleedingdev\/braces/,
  );
});

test('external linked package trees cannot satisfy packed installation', async t => {
  const f = await installedFixture(t);
  const { assertPackedSidecarInstall } = await load();
  const source = path.join(f.workspace, 'node_modules/@bleedingdev/braces');
  const external = path.join(f.root, 'borrowed-braces');
  fs.renameSync(source, external);
  fs.symlinkSync(external, source, 'junction');
  assert.throws(
    () =>
      assertPackedSidecarInstall(
        f.workspace,
        f.sidecars.packages,
        f.registryUrl,
        f.served,
      ),
    /escaped the clean installation/,
  );
});

test('qualification checks accepted Node, npm, and pnpm before allocating a consumer', async () => {
  const { assertQualificationToolchain } = await load();
  const tools = { node: process.version, npm: '11.19.1', pnpm: '12.11.2' };
  /** @param {string} tool */
  const command = tool => {
    assert.ok(tool === 'node' || tool === 'npm' || tool === 'pnpm');
    return Buffer.from(`${tools[tool]}\n`);
  };
  assert.doesNotThrow(() => assertQualificationToolchain(tools, command));
  assert.throws(
    () => assertQualificationToolchain({ ...tools, node: 'v22.0.0' }, command),
    /Node.js drift/,
  );
  assert.throws(
    () => assertQualificationToolchain({ ...tools, npm: '0.0.0' }, command),
    /npm drift/,
  );
  assert.throws(
    () => assertQualificationToolchain({ ...tools, pnpm: '0.0.0' }, command),
    /pnpm drift/,
  );
});

test('early registry failure removes only the newly allocated consumer', async t => {
  const f = await fixture(t);
  const { qualifyPackedSidecars } = await load();
  const sentinel = path.join(f.root, 'caller-owned.txt');
  fs.writeFileSync(sentinel, 'keep');
  await assert.rejects(
    () =>
      qualifyPackedSidecars(
        { manifest: { profile: 'parser' }, sidecars: f.sidecars },
        {
          scratchRoot: f.root,
          startRegistry: async () => {
            throw new Error('registry failed');
          },
        },
      ),
    /registry failed/,
  );
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  assert.deepEqual(
    fs
      .readdirSync(f.root)
      .filter(name => name.startsWith('sidecar-qualification-')),
    [],
  );
});

test('parser qualification installs protected Braces and cleans up after success', async t => {
  const f = await fixture(t);
  const { qualifyPackedSidecars } = await load();
  let workspace;
  let closed = false;
  let checkedTree = false;
  let ranProbe = false;
  const probes = await qualifyPackedSidecars(
    { manifest: { profile: 'parser' }, sidecars: f.sidecars },
    {
      scratchRoot: f.root,
      startRegistry: async () => ({
        registryUrl: f.registryUrl,
        servedTarballs: f.served,
        stop: async () => {
          closed = true;
        },
      }),
      run: async (command, args, { cwd, env }) => {
        if (command === process.execPath) {
          ranProbe = true;
          return;
        }
        if (command === 'npm' && args[0] === 'ls') {
          checkedTree = args.includes('--all');
          return;
        }
        assert.equal(command, 'npm');
        assert.equal(args[0], 'install');
        workspace = cwd;
        assert.ok(args.includes('--strict-peer-deps'));
        assert.ok(args.includes('--ignore-scripts'));
        assert.ok(!args.includes('--legacy-peer-deps'));
        const { NODE_PATH } = env;
        assert.equal(NODE_PATH, undefined);
        const manifest = JSON.parse(
          fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'),
        );
        assert.deepEqual(manifest.overrides, {
          'braces@>=3.0.0 <3.0.4': 'npm:@bleedingdev/braces@3.0.4',
        });
        assert.deepEqual(manifest.dependencies, {
          '@bleedingdev/braces': '3.0.4',
          micromatch: '4.0.8',
          'fast-glob': '3.3.3',
          'find-workspaces': '0.3.1',
          '@rsbuild/plugin-source-build': '1.0.7',
          ultracite: '8.4.2',
          oxlint: '1.99.0',
          oxfmt: '0.84.0',
          typescript: '7.1.2',
        });
        f.install(cwd);
      },
    },
  );
  assert.deepEqual(probes, {
    'packed-install': true,
    'braces-api': true,
    'braces-depth-guard': true,
    'glob-api': true,
    'ultracite-api': true,
  });
  assert.equal(checkedTree, true);
  assert.equal(ranProbe, true);
  assert.equal(closed, true);
  assert.ok(workspace);
  assert.equal(fs.existsSync(workspace), false);
  assert.equal(fs.existsSync(path.join(f.root, 'qualification.json')), false);
});

/** @type {[string, FixtureOptions, Record<string,string>, RegExp][]} */
const closedProfiles = [
  [
    'mf-sdk',
    { sdk: true },
    { '@bleedingdev/mf-sdk': '2.9.5' },
    /SDK import condition resolved to CJS/,
  ],
  [
    'tanstack-redact',
    { redact: true },
    { '@bleedingdev/tanstack-redact': '0.3.5' },
    /dist[/\\]server[/\\]stream\.js/,
  ],
];
for (const [profile, options, dependencies, failure] of closedProfiles) {
  test(`${profile} installs only its closed dependency and rejects a packed stub`, async t => {
    const f = await fixture(t, options);
    const { qualifyPackedSidecars } = await load();
    let workspace;
    let closed = false;
    await assert.rejects(
      qualifyPackedSidecars(
        { manifest: { profile }, sidecars: f.sidecars },
        {
          scratchRoot: f.root,
          startRegistry: async () => ({
            registryUrl: f.registryUrl,
            servedTarballs: f.served,
            stop: async () => {
              closed = true;
            },
          }),
          run: async (command, args, { cwd, env }) => {
            if (command === 'npm') {
              if (args[0] !== 'install') return;
              const manifest = JSON.parse(
                fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'),
              );
              assert.deepEqual(manifest.dependencies, dependencies);
              workspace = cwd;
              f.install(cwd);
              return;
            }
            if (profile === 'mf-sdk')
              assert.ok(args.includes('--experimental-vm-modules'));
            execFileSync(command, args, {
              cwd,
              env,
              stdio: 'pipe',
              timeout: 10_000,
            });
          },
        },
      ),
      failure,
    );
    assert.equal(closed, true);
    assert.ok(workspace);
    assert.equal(fs.existsSync(workspace), false);
  });
}

test('qualification rejects missing, unknown or mismatched profiles before installation', async t => {
  const { qualifyPackedSidecars } = await load();
  const { sidecars } = await fixture(t, { sdk: true });
  for (const verified of [
    { sidecars },
    { manifest: { profile: 'unknown' }, sidecars },
  ]) {
    await assert.rejects(
      qualifyPackedSidecars(verified),
      /Unknown sidecar profile/,
    );
  }
  for (const invalid of ['null', '{"packages":{}}', '{"packages":[]}']) {
    await assert.rejects(
      qualifyPackedSidecars({
        manifest: { profile: 'parser' },
        sidecars: JSON.parse(invalid),
      }),
      /Expected verified sidecar packages/,
    );
  }
  /** @type {[string, string, string][]} */
  const mismatches = [
    ['mf-sdk', '@bleedingdev/mf-sdk', '2.9.3'],
    ['tanstack-redact', '@tanstack/redact', '0.2.1'],
  ];
  const item = sidecars.packages[0];
  assert.ok(item);
  for (const [profile, name, version] of mismatches) {
    await assert.rejects(
      qualifyPackedSidecars({
        manifest: { profile },
        sidecars: { packages: [{ ...item, name, version }] },
      }),
      /closed profile/,
    );
  }
});

test('unknown qualification flags cannot select a different registry or installation', async () => {
  const { runSidecarQualificationCli } = await load();
  for (const args of [
    ['--registry', 'https://example.test'],
    ['--skip-install'],
    ['--out'],
    ['--out=elsewhere'],
    ['--receipt=elsewhere'],
  ]) {
    await assert.rejects(
      () => runSidecarQualificationCli(args),
      /Unknown argument|requires a value/,
    );
  }
  await assert.rejects(
    () => runSidecarQualificationCli(['--out', os.tmpdir()]),
    /must be inside/,
  );
  await assert.rejects(
    () => runSidecarQualificationCli(['--receipt', os.tmpdir()]),
    /must be inside/,
  );
});

test('workspace lease covers the dependency directory and releases after registry closure', async t => {
  const f = await fixture(t);
  const { qualifyPackedSidecars } = await load();
  /** @type {string | undefined} */
  let leased;
  let closed = false;
  let released = false;
  await assert.rejects(
    () =>
      qualifyPackedSidecars(
        { manifest: { profile: 'parser' }, sidecars: f.sidecars },
        {
          scratchRoot: f.root,
          onWorkspace: (workspace, { dependenciesPath, ownerPid }) => {
            assert.equal(
              dependenciesPath,
              path.join(workspace, 'node_modules'),
            );
            assert.ok(fs.statSync(dependenciesPath).isDirectory());
            assert.equal(ownerPid, process.pid);
            leased = workspace;
            return () => {
              assert.equal(closed, true);
              released = true;
            };
          },
          startRegistry: async () => ({
            registryUrl: f.registryUrl,
            servedTarballs: f.served,
            stop: async () => {
              closed = true;
            },
          }),
          run: async (command, args, { cwd }) => {
            assert.equal(command, 'npm');
            assert.equal(args[0], 'install');
            assert.equal(leased, cwd);
            assert.equal(released, false);
            fs.writeFileSync(path.join(cwd, 'node_modules', 'partial'), '');
            throw new Error('finite install failure');
          },
        },
      ),
    /finite install failure/,
  );
  assert.equal(released, true);
  assert.ok(leased);
  assert.equal(fs.existsSync(leased), false);
});

test('an already cancelled qualification allocates no workspace', async t => {
  const f = await fixture(t);
  const { qualifyPackedSidecars } = await load();
  const controller = new AbortController();
  controller.abort(new Error('cancelled before allocation'));
  await assert.rejects(
    () =>
      qualifyPackedSidecars(
        { manifest: { profile: 'parser' }, sidecars: f.sidecars },
        { scratchRoot: f.root, signal: controller.signal },
      ),
    /cancelled before allocation/,
  );
  assert.deepEqual(
    fs
      .readdirSync(f.root)
      .filter(name => name.startsWith('sidecar-qualification-')),
    [],
  );
});

test('Darwin zombie-only EPERM requires a complete owned process-group snapshot', async () => {
  const { qualificationGroupHasLiveMembers } = await load();
  assert.throws(
    () =>
      qualificationGroupHasLiveMembers(123, {
        kill: () => {
          throw null;
        },
      }),
    error => error === null,
  );
  const denied = Object.assign(new Error('not signalable'), { code: 'EPERM' });
  /** @param {string} snapshot @returns {{platform: NodeJS.Platform, uid:number, kill:()=>never, readProcessTable:()=>string}} */
  const options = snapshot => ({
    platform: 'darwin',
    uid: 501,
    kill: () => {
      throw denied;
    },
    readProcessTable: () => snapshot,
  });
  assert.equal(
    qualificationGroupHasLiveMembers(
      123,
      options('124 123 501 Z\n125 456 0 S'),
    ),
    false,
  );
  assert.throws(
    () => qualificationGroupHasLiveMembers(123, options('124 123 501 S')),
    error => error === denied,
  );
  assert.throws(
    () => qualificationGroupHasLiveMembers(123, options('124 123 0 Z')),
    /foreign owner/,
  );
  assert.throws(
    () => qualificationGroupHasLiveMembers(123, options('unreadable row')),
    /Cannot confirm/,
  );
  assert.throws(
    () =>
      qualificationGroupHasLiveMembers(123, {
        ...options('124 123 501 Z'),
        platform: 'linux',
      }),
    error => error === denied,
  );
});

for (const failure of ['timeout', 'cancellation']) {
  test(`${failure} terminates an ignoring grandchild before releasing and removing its workspace`, {
    skip: process.platform === 'win32',
    timeout: 20_000,
  }, async t => {
    const f = await fixture(t);
    const { qualifyPackedSidecars, runChild } = await load();
    const controller = new AbortController();
    const readyPath = path.join(f.root, 'child-ready.json');
    const terminatedPath = path.join(f.root, 'grandchild-term.json');
    const grandchildPath = path.join(f.root, 'grandchild.cjs');
    const childPath = path.join(f.root, 'child.cjs');
    fs.writeFileSync(
      grandchildPath,
      `const fs = require('node:fs');
process.on('SIGTERM', () => fs.writeFileSync(process.argv[2], JSON.stringify({ workspaceExists: fs.existsSync(process.cwd()) })));
setInterval(() => {}, 1000);
process.send('ready');
`,
    );
    fs.writeFileSync(
      childPath,
      `const fs = require('node:fs');
const { spawn } = require('node:child_process');
process.on('SIGTERM', () => process.exit(0));
const child = spawn(process.execPath, [process.argv[2], process.argv[4]], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
child.once('message', () => fs.writeFileSync(process.argv[3], JSON.stringify({ child: process.pid, grandchild: child.pid })));
setInterval(() => {}, 1000);
`,
    );
    /** @param {number} pid */
    const alive = pid => {
      try {
        return !execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        })
          .trim()
          .startsWith('Z');
      } catch (error) {
        if (error instanceof Error && 'status' in error && error.status === 1)
          return false;
        throw error;
      }
    };
    /** @param {()=>boolean} predicate */
    const waitFor = async predicate => {
      const deadline = performance.now() + 8_000;
      while (!predicate()) {
        assert.ok(
          performance.now() < deadline,
          'Owned child fixture did not settle',
        );
        await sleep(25);
      }
    };
    /** @type {{child:number, grandchild:number} | undefined} */
    let childPids;
    let allocated;
    let released = false;
    let closed = false;
    const task = qualifyPackedSidecars(
      { manifest: { profile: 'parser' }, sidecars: f.sidecars },
      {
        scratchRoot: f.root,
        signal: controller.signal,
        startRegistry: async () => ({
          registryUrl: f.registryUrl,
          servedTarballs: f.served,
          stop: async () => {
            closed = true;
          },
        }),
        onWorkspace: workspace => {
          allocated = workspace;
          return () => {
            const pids = JSON.parse(fs.readFileSync(readyPath, 'utf8'));
            assert.equal(alive(pids.child), false);
            assert.equal(alive(pids.grandchild), false);
            assert.equal(closed, true);
            assert.equal(fs.existsSync(workspace), true);
            assert.deepEqual(
              JSON.parse(fs.readFileSync(terminatedPath, 'utf8')),
              { workspaceExists: true },
            );
            released = true;
          };
        },
        run: (_command, _args, options) =>
          runChild(
            process.execPath,
            [childPath, grandchildPath, readyPath, terminatedPath],
            { ...options, timeoutMs: failure === 'timeout' ? 1_000 : 15_000 },
          ),
      },
    );
    // Attach the rejection assertion before waiting for subprocess readiness.
    const rejected = assert.rejects(task, error => {
      assert.ok(
        !(error instanceof AggregateError),
        require('node:util').inspect(error, { depth: 8 }),
      );
      assert.ok(error instanceof Error);
      if (failure === 'timeout') assert.match(error.message, /timeout/);
      else assert.equal(error.cause, controller.signal.reason);
      return true;
    });
    try {
      await waitFor(() => fs.existsSync(readyPath));
      childPids = JSON.parse(fs.readFileSync(readyPath, 'utf8'));
      assert.ok(childPids);
      assert.equal(alive(childPids.grandchild), true);
      if (failure === 'cancellation')
        controller.abort(new Error('cancel the owned descendant proof'));
      await rejected;
      assert.equal(released, true);
      assert.ok(allocated);
      assert.equal(fs.existsSync(allocated), false);
    } finally {
      controller.abort();
      if (childPids === undefined && fs.existsSync(readyPath))
        childPids = JSON.parse(fs.readFileSync(readyPath, 'utf8'));
      if (childPids !== undefined) {
        try {
          if (alive(childPids.child) || alive(childPids.grandchild))
            process.kill(-childPids.child, 'SIGKILL');
        } catch (error) {
          assert.ok(error instanceof Error && 'code' in error);
          if (process.platform === 'darwin' && error.code === 'EPERM') {
            assert.equal(alive(childPids.child), false);
            assert.equal(alive(childPids.grandchild), false);
          } else assert.equal(error.code, 'ESRCH');
        }
        const { grandchild } = childPids;
        await waitFor(() => !alive(grandchild));
      }
      await rejected;
    }
  });
}

test('cleanup preserves the original error and removes scratch after confirmed closure', async t => {
  const f = await fixture(t);
  const { qualifyPackedSidecars } = await load();
  await assert.rejects(
    () =>
      qualifyPackedSidecars(
        { manifest: { profile: 'parser' }, sidecars: f.sidecars },
        {
          scratchRoot: f.root,
          startRegistry: async () => ({
            registryUrl: f.registryUrl,
            servedTarballs: f.served,
            isClosed: () => true,
            stop: async () => {
              throw new Error('closed registry diagnostic');
            },
          }),
          run: async () => {
            throw new Error('original install failure');
          },
        },
      ),
    error => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.errors[0].message, /original install failure/);
      assert.match(error.errors[1].message, /closed registry diagnostic/);
      return true;
    },
  );
  assert.deepEqual(
    fs
      .readdirSync(f.root)
      .filter(name => name.startsWith('sidecar-qualification-')),
    [],
  );
});

test('unconfirmed registry closure retains owned scratch and reports its exact path', async t => {
  const f = await fixture(t);
  const { qualifyPackedSidecars } = await load();
  /** @type {string | undefined} */
  let allocated;
  let released = false;
  await assert.rejects(
    () =>
      qualifyPackedSidecars(
        { manifest: { profile: 'parser' }, sidecars: f.sidecars },
        {
          scratchRoot: f.root,
          onWorkspace: workspace => {
            allocated = workspace;
            return () => {
              released = true;
            };
          },
          startRegistry: async () => ({
            registryUrl: f.registryUrl,
            servedTarballs: f.served,
            isClosed: () => false,
            stop: async () => {
              throw new Error('registry remains live');
            },
          }),
          run: async () => {
            throw new Error('original install failure');
          },
        },
      ),
    error => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.errors[0].message, /original install failure/);
      const workspace = allocated;
      assert.ok(workspace);
      assert.ok(error.errors.some(item => item.message.includes(workspace)));
      return true;
    },
  );
  assert.ok(allocated);
  assert.equal(fs.existsSync(allocated), true);
  assert.equal(released, false);
});
