// Consumer: publish-bleedingdev.yml qualify-source and prepare-release jobs.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { parse } = require('yaml');

const scriptPath = path.join(__dirname, '..', 'source-qualification.mjs');

const loadHelper = () => import(pathToFileURL(scriptPath).href);

const repository = 'BleedingDev/ultramodern.js';
const qualifiedCommit = 'a'.repeat(40);
const otherCommit = 'b'.repeat(40);

/** @param {(root: string) => Promise<void>} body */
const withTempDir = async body => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-qualification-'));
  try {
    return await body(root);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

/** @param {string} filePath @param {unknown} value */
const writeReceipt = (filePath, value) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
};

const acceptedReceipt = () => ({
  schema: 'bleedingdev.ultramodern.source-qualification',
  schemaVersion: 2,
  source: { repository, commit: qualifiedCommit },
  runId: '77',
  runAttempt: '2',
  runIdentity: `github:${repository}:run:77:attempt:2`,
  integration: { mode: 'in-run', runId: '77', runAttempt: '2' },
});

const qualifiedTree = 'c'.repeat(40);
const reusedIntegration = () => ({
  runId: '66',
  runAttempt: '1',
  testedCommit: 'd'.repeat(40),
  tree: qualifiedTree,
  url: `https://github.com/${repository}/actions/runs/66`,
  lockfileSha256: 'e'.repeat(64),
});
const reusedReceipt = () => ({
  ...acceptedReceipt(),
  integration: {
    mode: 'reused',
    repository,
    workflow: '.github/workflows/integration-test.yml',
    ...reusedIntegration(),
  },
});

const verifyArgs = {
  receiptPath: '',
  repository,
  runAttempt: '2',
  runId: '77',
};

test('source registry keeps a finite npm publish request limit', async () => {
  const { createVerdaccioConfig } = await import(
    '../lib/source-create-proof/runtime-proof/registry.mjs'
  );
  const config = createVerdaccioConfig({
    storageDir: '/fixture/storage',
    htpasswdPath: '/fixture/htpasswd',
    scope: 'bleedingdev',
  });
  const limit = /^(\d+)mb$/u.exec(parse(config).max_body_size);
  assert.ok(limit, 'source registry must retain a finite request limit');
  assert.ok(Number(limit[1]) > 0 && Number(limit[1]) <= 100);
});

test('a qualification receipt binds the qualified commit to its own run', async () => {
  const { createSourceQualification, verifySourceQualification } =
    await loadHelper();
  await withTempDir(async root => {
    const outPath = path.join(root, 'nested', 'source-qualification.json');
    const receipt = createSourceQualification({
      commit: qualifiedCommit,
      integrationDecision: 'run',
      outPath,
      repository,
      runAttempt: '2',
      runId: '77',
    });

    assert.deepEqual(receipt, acceptedReceipt());
    assert.deepEqual(
      verifySourceQualification({ ...verifyArgs, receiptPath: outPath }),
      acceptedReceipt(),
    );
  });
});

test('a qualification receipt cannot be minted for an unresolved source', async () => {
  const { createSourceQualification } = await loadHelper();
  await withTempDir(async root => {
    const outPath = path.join(root, 'source-qualification.json');
    for (const invalid of [
      { commit: 'HEAD' },
      { commit: qualifiedCommit.toUpperCase() },
      { repository: 'ultramodern.js' },
      { runId: '0' },
      { runAttempt: 'latest' },
    ]) {
      assert.throws(
        () =>
          createSourceQualification({
            commit: qualifiedCommit,
            integrationDecision: 'run',
            outPath,
            repository,
            runAttempt: '2',
            runId: '77',
            ...invalid,
          }),
        /is not a valid/u,
      );
    }
    assert.equal(fs.existsSync(outPath), false);
  });
});

test('an ancestral bundle cannot promote another commit qualification', async () => {
  const { verifySourceQualification } = await loadHelper();
  await withTempDir(async root => {
    const receiptPath = path.join(root, 'source-qualification.json');
    writeReceipt(receiptPath, acceptedReceipt());

    assert.throws(
      () =>
        verifySourceQualification({
          ...verifyArgs,
          expectedCommit: otherCommit,
          receiptPath,
        }),
      /was not qualified at its own source commit/u,
    );
  });
});

test('verification rejects a receipt from another run, attempt, or repository', async () => {
  const { verifySourceQualification } = await loadHelper();
  await withTempDir(async root => {
    const receiptPath = path.join(root, 'source-qualification.json');

    for (const forged of [
      { runId: '78', runIdentity: `github:${repository}:run:78:attempt:2` },
      { runAttempt: '1', runIdentity: `github:${repository}:run:77:attempt:1` },
      {
        source: { repository: 'BleedingDev/other', commit: qualifiedCommit },
        runIdentity: 'github:BleedingDev/other:run:77:attempt:2',
      },
      // Self-consistent fields, forged identity string: the receipt claims a
      // run that never qualified anything.
      { runIdentity: `github:${repository}:run:99:attempt:9` },
    ]) {
      writeReceipt(receiptPath, { ...acceptedReceipt(), ...forged });
      assert.throws(
        () => verifySourceQualification({ ...verifyArgs, receiptPath }),
        /was not produced by the recovered run/u,
      );
    }
  });
});

test('verification rejects a receipt that is not the strict schema', async () => {
  const { verifySourceQualification } = await loadHelper();
  await withTempDir(async root => {
    const receiptPath = path.join(root, 'source-qualification.json');

    writeReceipt(receiptPath, { ...acceptedReceipt(), extra: true });
    assert.throws(
      () => verifySourceQualification({ ...verifyArgs, receiptPath }),
      /strict receipt shape/u,
    );
  });
});

test('a receipt records the reused integration run only for the identical tree', async () => {
  const { createSourceQualification, verifySourceQualification } =
    await loadHelper();
  await withTempDir(async root => {
    const outPath = path.join(root, 'source-qualification.json');
    const receipt = createSourceQualification({
      commit: qualifiedCommit,
      integrationDecision: 'reuse',
      outPath,
      repository,
      reusedIntegration: reusedIntegration(),
      runAttempt: '2',
      runId: '77',
      sourceTree: qualifiedTree,
    });
    assert.deepEqual(receipt, reusedReceipt());
    assert.deepEqual(
      verifySourceQualification({ ...verifyArgs, receiptPath: outPath }),
      reusedReceipt(),
    );

    /** @type {[Record<string, unknown>, string | undefined][]} */
    const invalidReuse = [
      [{}, 'f'.repeat(40)],
      [{}, undefined],
      [
        {
          runId: '77',
          url: `https://github.com/${repository}/actions/runs/77`,
        },
        qualifiedTree,
      ],
      [{ url: `https://github.com/other/repo/actions/runs/66` }, qualifiedTree],
      [{ lockfileSha256: 'short' }, qualifiedTree],
      [{ runAttempt: undefined }, qualifiedTree],
    ];
    for (const [overrides, sourceTree] of invalidReuse) {
      assert.throws(() =>
        createSourceQualification({
          commit: qualifiedCommit,
          integrationDecision: 'reuse',
          outPath: path.join(root, 'rejected.json'),
          repository,
          reusedIntegration: { ...reusedIntegration(), ...overrides },
          runAttempt: '2',
          runId: '77',
          sourceTree,
        }),
      );
    }
    assert.throws(
      () =>
        createSourceQualification({
          commit: qualifiedCommit,
          integrationDecision: 'skip',
          outPath: path.join(root, 'rejected.json'),
          repository,
          runAttempt: '2',
          runId: '77',
        }),
      /Unknown integration decision/u,
    );
    assert.equal(fs.existsSync(path.join(root, 'rejected.json')), false);
  });
});

test('verification rejects missing integration, unknown schemas, and forged evidence', async () => {
  const { verifySourceQualification } = await loadHelper();
  await withTempDir(async root => {
    const receiptPath = path.join(root, 'source-qualification.json');
    const { integration, ...withoutEvidence } = acceptedReceipt();
    writeReceipt(receiptPath, withoutEvidence);
    assert.throws(
      () => verifySourceQualification({ ...verifyArgs, receiptPath }),
      /strict receipt shape/u,
    );
    writeReceipt(receiptPath, { ...acceptedReceipt(), schemaVersion: 1 });
    assert.throws(
      () => verifySourceQualification({ ...verifyArgs, receiptPath }),
      /Unknown source qualification schema/u,
    );
    for (const forged of [
      { ...integration, runId: '78' },
      { ...integration, runAttempt: '1' },
      { mode: 'in-run', runId: '77', runAttempt: '2', extra: true },
      { mode: 'skipped', runId: '77', runAttempt: '2' },
      {
        ...reusedReceipt().integration,
        workflow: '.github/workflows/other.yml',
      },
      { ...reusedReceipt().integration, repository: 'someone/fork' },
      { ...reusedReceipt().integration, tree: 'HEAD' },
    ]) {
      writeReceipt(receiptPath, { ...acceptedReceipt(), integration: forged });
      assert.throws(
        () => verifySourceQualification({ ...verifyArgs, receiptPath }),
        /does not record valid integration evidence/u,
      );
    }
  });
});

test('the CLI fails closed on an unknown command', () => {
  const unknown = spawnSync(process.execPath, [scriptPath, 'promote'], {
    encoding: 'utf8',
  });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown source qualification command/u);
});

// Consumer: `pnpm ultramodern:source-create-proof` root release gate.
test('source-create-proof gate runs erp-10 source acceptance and refuses weaker modes', async () => {
  const entrypoint = await import(
    pathToFileURL(
      path.join(__dirname, '..', 'validate-source-create-proof.mjs'),
    ).href
  );
  const { parseArgs } = await import('../run-release-acceptance.mjs');
  const release = path.resolve(
    __dirname,
    '../../../.modern/bleedingdev-publish',
  );
  /** @type {ReturnType<typeof import('../run-release-acceptance.mjs').parseArgs>[]} */
  const calls = [];
  const exitCode = await entrypoint.main(
    [],
    {},
    async (/** @type {string[]} */ argv) => {
      calls.push(parseArgs(argv));
      return 1;
    },
  );
  assert.equal(exitCode, 1);
  assert.equal(calls.length, 1);
  const [options] = calls;
  assert.ok(options);
  assert.equal(options.mode, 'prepublish');
  assert.equal(options.scaleProfile, 'erp-10');
  assert.equal(options.manifestPath, path.join(release, 'manifest.json'));
  assert.equal(
    options.receiptPath,
    path.join(release, 'acceptance-receipt.json'),
  );

  for (const weaker of [['--verify-receipt'], ['--mode', 'published']]) {
    assert.throws(
      () => entrypoint.sourceCreateProofArgs(weaker, {}),
      /always executes source acceptance/u,
    );
  }
});

test('an optional acceptance store preserves release bindings in every mode', async () => {
  const { parseArgs } = await import(
    pathToFileURL(path.join(__dirname, '..', 'run-release-acceptance.mjs')).href
  );
  const manifest = path.resolve('release', 'manifest.json');
  const receipt = path.resolve('release', 'acceptance-receipt.json');
  const storeInput =
    path.join(path.parse(manifest).root, 'pnpm', 'cache') +
    `${path.sep}..${path.sep}store`;
  for (const mode of ['prepublish', 'published', 'verify']) {
    const argv = [
      '--mode',
      mode,
      '--manifest',
      manifest,
      '--receipt',
      receipt,
      '--expected-source-revision',
      qualifiedCommit,
      '--expected-version',
      '3.9.0-ultramodern.2026100301',
      '--run-identity',
      'local:renderer-C2-erp10-20261003',
      '--scale-profile',
      'erp-10',
      ...(mode === 'verify' ? ['--expected-mode', 'source'] : []),
      ...(mode === 'published'
        ? ['--source-receipt', path.resolve('release', 'source-receipt.json')]
        : []),
    ];
    const defaults = parseArgs(argv);
    assert.equal(defaults.storeDir, undefined);
    const withStore = parseArgs([...argv, '--store-dir', storeInput]);
    assert.equal(withStore.storeDir, path.resolve(storeInput));
    assert.deepEqual({ ...withStore, storeDir: undefined }, defaults);
    assert.equal(withStore.mode, mode);
    assert.equal(withStore.manifestPath, manifest);
    assert.equal(withStore.receiptPath, receipt);
    assert.equal(withStore.expectedSourceRevision, qualifiedCommit);
  }
});

test('an optional prepublish work directory preserves release, run, scale, and store bindings', async () => {
  const { parseArgs } = await import(
    pathToFileURL(path.join(__dirname, '..', 'run-release-acceptance.mjs')).href
  );
  const manifest = path.resolve('release', 'manifest.json');
  const receipt = path.resolve('release', 'acceptance-receipt.json');
  const store = path.resolve('shared-pnpm-store');
  const workInput =
    path.join(path.parse(manifest).root, 'acceptance', 'previous') +
    `${path.sep}..${path.sep}retained`;
  const base = [
    '--manifest',
    manifest,
    '--receipt',
    receipt,
    '--expected-source-revision',
    qualifiedCommit,
    '--expected-version',
    '3.9.0-ultramodern.2026100301',
    '--run-identity',
    'local:renderer-C2-erp10-20261003',
    '--scale-profile',
    'erp-10',
    '--store-dir',
    store,
  ];
  for (const modeArgs of [[], ['--mode', 'prepublish']]) {
    const argv = [...base, ...modeArgs];
    const defaults = parseArgs(argv);
    assert.equal(defaults.workDir, undefined);
    const withWorkDir = parseArgs([...argv, '--work-dir', workInput]);
    assert.equal(withWorkDir.workDir, path.resolve(workInput));
    assert.deepEqual({ ...withWorkDir, workDir: undefined }, defaults);
    assert.equal(withWorkDir.mode, 'prepublish');
    assert.equal(withWorkDir.manifestPath, manifest);
    assert.equal(withWorkDir.receiptPath, receipt);
    assert.equal(withWorkDir.expectedSourceRevision, qualifiedCommit);
    assert.equal(withWorkDir.expectedVersion, '3.9.0-ultramodern.2026100301');
    assert.equal(withWorkDir.runIdentity, 'local:renderer-C2-erp10-20261003');
    assert.equal(withWorkDir.scaleProfile, 'erp-10');
    assert.equal(withWorkDir.storeDir, store);
  }
});

for (const option of ['--store-dir', '--work-dir']) {
  test(`acceptance rejects relative, empty, duplicate, and invalid ${option} arguments`, async () => {
    const { parseArgs } = await import('../run-release-acceptance.mjs');
    const base = [
      '--manifest',
      path.resolve('release', 'manifest.json'),
      '--receipt',
      path.resolve('release', 'acceptance-receipt.json'),
    ];
    for (const value of [
      'relative',
      '../outside',
      ' ',
      path.resolve('bad\0dir'),
    ]) {
      assert.throws(
        () => parseArgs([...base, option, value]),
        /must be an absolute path/u,
      );
    }
    for (const suffix of [[], [''], ['--mode']]) {
      assert.throws(
        () => parseArgs([...base, option, ...suffix]),
        /requires a value/u,
      );
    }
    const dir = path.resolve('retained');
    assert.throws(
      () => parseArgs([...base, option, dir, option, dir]),
      /Duplicate argument/u,
    );
  });
}

test('a caller-owned work directory is rejected for published and verify modes', async () => {
  const { parseArgs } = await import(
    pathToFileURL(path.join(__dirname, '..', 'run-release-acceptance.mjs')).href
  );
  const base = [
    '--manifest',
    path.resolve('release', 'manifest.json'),
    '--receipt',
    path.resolve('release', 'acceptance-receipt.json'),
    '--work-dir',
    path.resolve('retained'),
  ];
  for (const modeArgs of [
    [
      '--mode',
      'published',
      '--source-receipt',
      path.resolve('release', 'source-receipt.json'),
    ],
    ['--mode', 'verify'],
    ['--verify-receipt'],
  ]) {
    assert.throws(() => parseArgs([...base, ...modeArgs]), /prepublish/u);
  }
});

test('source-create-proof forwards the optional store without weakening ERP acceptance', async () => {
  const entrypoint = await import(
    pathToFileURL(
      path.join(__dirname, '..', 'validate-source-create-proof.mjs'),
    ).href
  );
  const acceptance = await import(
    pathToFileURL(path.join(__dirname, '..', 'run-release-acceptance.mjs')).href
  );
  const store = path.resolve('shared-pnpm-store');
  const manifest = path.resolve('release', 'manifest.json');
  const receipt = path.resolve('release', 'acceptance-receipt.json');
  /** @type {ReturnType<typeof import('../run-release-acceptance.mjs').parseArgs>[]} */
  const calls = [];
  const exitCode = await entrypoint.main(
    [
      '--',
      '--store-dir',
      store,
      '--manifest',
      manifest,
      '--receipt',
      receipt,
      '--expected-source-revision',
      qualifiedCommit,
      '--expected-version',
      '3.9.0-ultramodern.2026100301',
      '--run-identity',
      'local:renderer-C2-erp10-20261003',
    ],
    {},
    async (/** @type {string[]} */ argv) => {
      calls.push(acceptance.parseArgs(argv));
      return 0;
    },
  );
  assert.equal(exitCode, 0);
  assert.equal(calls.length, 1);
  const [options] = calls;
  assert.ok(options);
  assert.equal(options.storeDir, store);
  assert.equal(options.mode, 'prepublish');
  assert.equal(options.scaleProfile, 'erp-10');
  assert.equal(options.manifestPath, manifest);
  assert.equal(options.receiptPath, receipt);
  assert.equal(options.expectedSourceRevision, qualifiedCommit);
  assert.equal(options.expectedVersion, '3.9.0-ultramodern.2026100301');
  assert.equal(options.runIdentity, 'local:renderer-C2-erp10-20261003');
});

test('the source registry requires both hashes from the exact version, not latest', async () => {
  const { readRegistryDistFromPackument } = await import(
    '../lib/source-create-proof/runtime-proof/registry.mjs'
  );
  const registry = { registryUrl: 'http://127.0.0.1:12345/' };
  const dist = { integrity: 'fixture-integrity', shasum: 'fixture-shasum' };
  /** @param {unknown} versions */
  const read = versions =>
    readRegistryDistFromPackument(
      '@bleedingdev/cohort@1.0.0',
      registry,
      async url => {
        assert.equal(
          String(url),
          `${registry.registryUrl}@bleedingdev%2fcohort`,
        );
        return Response.json({ 'dist-tags': { latest: '2.0.0' }, versions });
      },
    );
  assert.deepEqual(await read({ '1.0.0': { dist }, '2.0.0': {} }), dist);
  for (const versions of [
    { '2.0.0': { dist } },
    { '1.0.0': { dist: null } },
    { '1.0.0': { dist: { ...dist, shasum: '' } } },
    { '1.0.0': { dist: { ...dist, integrity: 1 } } },
    [],
  ]) {
    await assert.rejects(read(versions), /missing dist metadata/u);
  }
});

test('a source registry cannot leak a port lease when writing its configuration fails', async () => {
  const { startEphemeralRegistry, VERDACCIO_INTEGRITY } = await import(
    '../lib/source-create-proof/runtime-proof/registry.mjs'
  );
  await withTempDir(async rootDir => {
    fs.mkdirSync(path.join(rootDir, 'verdaccio.yaml'));
    let bound = false;
    await assert.rejects(
      startEphemeralRegistry({
        rootDir,
        releaseDir: rootDir,
        release: await registryRelease(rootDir),
        runImpl: () => JSON.stringify(VERDACCIO_INTEGRITY),
        leasePortImpl: async () => {
          bound = true;
          return {
            port: 12345,
            release: async () => {
              bound = false;
              return 12345;
            },
          };
        },
        spawnImpl: () => assert.fail('must not start an unconfigured process'),
      }),
      { code: 'EISDIR' },
    );
    assert.equal(bound, false);
  });
});

/** @param {string} rootDir */
async function registryRelease(rootDir) {
  const { createHash } = require('node:crypto');
  const { packFiles } = await import(
    '../../ultramodern-artifacts/reconstruct.mjs'
  );
  const { inspectNpmTarball } = await import(
    '../lib/prepare-bleedingdev-packages/release-artifacts.mjs'
  );
  const targetName = '@bleedingdev/cohort';
  const version = '1.0.0';
  const bytes = packFiles(
    new Map([
      [
        'package.json',
        {
          bytes: Buffer.from(JSON.stringify({ name: targetName, version })),
          mode: 0o644,
        },
      ],
    ]),
  );
  const { fileCount, unpackedSize, packageJsonSha256, fileListSha256 } =
    inspectNpmTarball(bytes);
  const tarballPath = 'tarballs/cohort.tgz';
  const artifactPath = path.join(rootDir, tarballPath);
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
  fs.writeFileSync(artifactPath, bytes);
  return {
    targetScope: 'bleedingdev',
    packages: [
      {
        targetName,
        version,
        sourceName: '@modern-js/cohort',
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        shasum: createHash('sha1').update(bytes).digest('hex'),
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
        fileCount,
        unpackedSize,
        packageJsonSha256,
        fileListSha256,
        tarballPath,
        artifactPath,
      },
    ],
    publishOrder: [targetName],
    release: { tag: 'latest' },
    tools: { node: process.version, npm: '11.21.3', pnpm: '12.31.0' },
  };
}

test('the source registry uses the same explicit external store for its integrity probe and dlx process', async () => {
  const { startEphemeralRegistry, VERDACCIO_INTEGRITY } = await import(
    '../lib/source-create-proof/runtime-proof/registry.mjs'
  );
  await withTempDir(async root => {
    const rootDir = path.join(root, 'registry');
    const storeDir = path.join(root, 'external-store');
    /** @type {{stage: string, env: NodeJS.ProcessEnv}[]} */
    const calls = [];
    const stopped = new Error('stop before creating a registry child');
    await assert.rejects(
      startEphemeralRegistry({
        release: await registryRelease(rootDir),
        releaseDir: rootDir,
        rootDir,
        storeDir,
        runImpl: (command, args, options) => {
          assert.equal(command, 'npm');
          assert.ok(args.includes('dist.integrity'));
          assert.ok(options.env);
          calls.push({ stage: 'integrity', env: options.env });
          return JSON.stringify(VERDACCIO_INTEGRITY);
        },
        leasePortImpl: async () => ({
          port: 12345,
          release: async () => 12345,
        }),
        spawnImpl: (command, args, options) => {
          assert.equal(command, 'pnpm');
          assert.equal(args[0], 'dlx');
          calls.push({ stage: 'dlx', env: options.env });
          throw stopped;
        },
      }),
      error => error === stopped,
    );
    assert.deepEqual(
      calls.map(call => call.stage),
      ['integrity', 'dlx'],
    );
    for (const { env } of calls) {
      assert.equal(env['npm_config_store_dir'], storeDir);
      assert.equal(env['pnpm_config_store_dir'], storeDir);
      assert.equal(env['npm_config_package_import_method'], 'clone-or-copy');
      assert.equal(env['pnpm_config_package_import_method'], 'clone-or-copy');
      assert.equal(env['npm_config_ignore_scripts'], undefined);
      assert.equal(env['pnpm_config_ignore_scripts'], undefined);
    }
  });
});

test('invalid source-registry stores fail before integrity, allocation, or child startup', async () => {
  const { startEphemeralRegistry } = await import(
    '../lib/source-create-proof/runtime-proof/registry.mjs'
  );
  await withTempDir(async rootDir => {
    const unexpected = () => {
      throw new Error('invalid stores must not start work');
    };
    for (const storeDir of [
      'relative-store',
      rootDir,
      path.join(rootDir, 'store'),
    ]) {
      await assert.rejects(
        startEphemeralRegistry({
          rootDir,
          releaseDir: rootDir,
          release: await registryRelease(rootDir),
          storeDir,
          runImpl: unexpected,
          leasePortImpl: unexpected,
          spawnImpl: unexpected,
        }),
        /must be an absolute path|must be outside/u,
      );
    }
  });
});

class RegistryProcess extends require('node:events').EventEmitter {
  exitCode = null;
  /** @type {NodeJS.Signals | null} */
  signalCode = null;
  /** @param {NodeJS.Signals} signal */
  kill(signal) {
    queueMicrotask(() => {
      this.signalCode = signal;
      this.emit('exit', null, signal);
    });
    return true;
  }
}

/**
 * @param {string} rootDir
 * @param {{failSeed?:boolean, failRestart?:boolean}} [failures]
 */
function registryPhaseFixture(
  rootDir,
  { failSeed = false, failRestart = false } = {},
) {
  /** @type {{storage: string, auth: {htpasswd: {file: string}}, packages: Record<string, {proxy?: string}>}[]} */
  const configs = [];
  /** @type {RegistryProcess[]} */
  const children = [];
  let seedVerified = false;
  /** @param {string} command */
  const spawnImpl = command => {
    assert.equal(command, '/qualified/pnpm');
    const phase = children.length;
    configs.push(
      parse(fs.readFileSync(path.join(rootDir, 'verdaccio.yaml'), 'utf8')),
    );
    const child = new RegistryProcess();
    children.push(child);
    if (phase === 1) {
      assert.equal(seedVerified, true);
      assert.equal(children[0]?.signalCode, 'SIGTERM');
      if (failRestart)
        queueMicrotask(() => child.emit('error', new Error('restart failed')));
    }
    return child;
  };
  /** @type {typeof fetch} */
  const fetchImpl = async url =>
    Response.json(
      String(url).includes('/-/user/') ? { token: 'fixture-token' } : {},
    );
  /** @type {typeof import('../lib/source-create-proof/runtime-proof/registry.mjs').publishReleaseTarballs} */
  const publishReleaseTarballsImpl = async (release, registry, token) => {
    assert.equal(token, 'fixture-token');
    assert.equal(registry.registryUrl, 'http://127.0.0.1:12345/');
    const [seed] = configs;
    assert.ok(seed);
    const rules = seed.packages;
    const firstMatch = Object.keys(rules).find(name =>
      ['@bleedingdev/cohort', '@bleedingdev/*', '**'].includes(name),
    );
    assert.equal(firstMatch, '@bleedingdev/cohort');
    const rule = rules[firstMatch];
    assert.ok(rule);
    assert.equal(rule.proxy, undefined);
    if (failSeed) throw new Error('seed integrity mismatch');
    seedVerified = true;
    fs.mkdirSync(seed.storage, { recursive: true });
    fs.writeFileSync(path.join(seed.storage, 'accepted'), 'verified artifact');
    const [pkg] = release.packages;
    assert.ok(pkg);
    const { sourceName, targetName, version, shasum, integrity } = pkg;
    return [{ sourceName, targetName, version, shasum, integrity }];
  };
  return {
    configs,
    children,
    spawnImpl,
    fetchImpl,
    publishReleaseTarballsImpl,
  };
}

test('invalid publisher responses stop the seed process before writing credentials', async () => {
  const { startEphemeralRegistry, VERDACCIO_INTEGRITY } = await import(
    '../lib/source-create-proof/runtime-proof/registry.mjs'
  );
  for (const body of ['{', 'null', '{"token":""}', '{"token":123}']) {
    await withTempDir(async rootDir => {
      const fixture = registryPhaseFixture(rootDir);
      await assert.rejects(
        startEphemeralRegistry({
          ...fixture,
          release: await registryRelease(rootDir),
          rootDir,
          releaseDir: rootDir,
          pnpmExecutable: '/qualified/pnpm',
          runImpl: () => JSON.stringify(VERDACCIO_INTEGRITY),
          leasePortImpl: async () => ({
            port: 12345,
            release: async () => 12345,
          }),
          fetchImpl: async url =>
            String(url).includes('/-/user/')
              ? new Response(body)
              : Response.json({}),
          publishReleaseTarballsImpl: async () =>
            assert.fail('invalid publisher'),
        }),
        /Verdaccio publisher response/u,
      );
      assert.equal(fixture.children.length, 1);
      assert.equal(fixture.children[0]?.signalCode, 'SIGTERM');
      assert.equal(fs.existsSync(path.join(rootDir, '.npmrc')), false);
    });
  }
});

for (const failure of [undefined, 'seed', 'restart']) {
  test(`source registry isolates seed publication and restores consumer history${failure !== undefined ? `; ${failure} failure stops the active child` : ''}`, async () => {
    const { startEphemeralRegistry, VERDACCIO_INTEGRITY } = await import(
      '../lib/source-create-proof/runtime-proof/registry.mjs'
    );
    await withTempDir(async rootDir => {
      const fixture = registryPhaseFixture(rootDir, {
        failSeed: failure === 'seed',
        failRestart: failure === 'restart',
      });
      const operation = startEphemeralRegistry({
        release: await registryRelease(rootDir),
        releaseDir: rootDir,
        pnpmExecutable: '/qualified/pnpm',
        rootDir,
        runImpl: () => JSON.stringify(VERDACCIO_INTEGRITY),
        leasePortImpl: async () => ({
          port: 12345,
          release: async () => 12345,
        }),
        ...fixture,
      });
      if (failure !== undefined) {
        await assert.rejects(
          operation,
          failure === 'seed' ? /seed integrity mismatch/ : /restart failed/,
        );
      } else {
        const registry = await operation;
        const [seed, consumer] = fixture.configs;
        assert.ok(seed);
        assert.ok(consumer);
        assert.equal(
          fs.readFileSync(path.join(consumer.storage, 'accepted'), 'utf8'),
          'verified artifact',
        );
        assert.ok(seed.auth.htpasswd.file.length > 0);
        assert.equal(consumer.auth.htpasswd.file, seed.auth.htpasswd.file);
        assert.equal(consumer.packages['@bleedingdev/cohort'], undefined);
        assert.deepEqual(consumer.packages['@bleedingdev/*'], {
          access: '$all',
          publish: '$authenticated',
          unpublish: '$authenticated',
          proxy: 'npmjs',
        });
        assert.equal(fixture.children[1]?.signalCode, null);
        await registry.stop();
      }
      assert.ok(
        fixture.children.every(child => child.signalCode === 'SIGTERM'),
      );
      assert.equal(fixture.children.length, failure === 'seed' ? 1 : 2);
    });
  });
}
