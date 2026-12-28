import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fixtureApi from '../../ultramodern-production-readiness/__tests__/support/operational-acceptance-fixture.js';
import * as receiptApi from '../../ultramodern-production-readiness/published-create-proof/acceptance-receipt.mjs';
import {
  canonicalJson,
  sha256,
} from '../../ultramodern-production-readiness/published-create-proof/dependency-closure-audit.mjs';

const { createOperationalAcceptanceReceiptFixture, fixtureClosureSha256 } =
  fixtureApi;

// Exercise the real CLI authentication and receipt verification without a
// registry, package install or ERP runtime. Keep the real support verifier
// between the simulated install and the synthetic receipt.
test('published CLI authenticates source acceptance and verifies full published runtime evidence independently', async t => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'published-acceptance-cli-'),
  );
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const version = '3.11.3-ultramodern.10';
  const name = '@bleedingdev/modern-js-ultramodern-create';
  const createPackage = {
    sourceName: '@modern-js/ultramodern-create',
    targetName: name,
    version,
    integrity: 'sha512-Zml4dHVyZQ==',
    packageJson: {
      name,
      version,
      ultramodern: { frameworkVersion: version },
      dependencies: { '@module-federation/runtime': '2.8.0' },
    },
  };
  const release = {
    aliases: { [createPackage.sourceName]: name },
    createPackage,
    packages: [createPackage],
    publishOrder: [name],
    dependencyGraph: { [name]: [] },
    release: { tag: 'latest', version },
    targetScope: 'bleedingdev',
    source: {
      commit: 'a'.repeat(40),
      repository: 'BleedingDev/ultramodern.js',
    },
    manifestSha256: 'b'.repeat(64),
    cohortDigest: 'c'.repeat(64),
  };
  const runIdentity =
    'github:BleedingDev/ultramodern.js:run:44928844954:attempt:1';
  async function writeReceipt(mode, receiptPath) {
    const receipt = receiptApi.createAcceptanceReceipt({
      release,
      mode,
      profile: { id: 'erp-10', verticalCount: 10 },
      createPackage: {
        packageName: name,
        version,
        exactSpecifier: `${name}@${version}`,
      },
      runtime: {
        arch: 'x64',
        node: '26.15.1',
        npm: '11.0.0',
        pnpm: '12.11.2',
        platform: 'linux',
        playwright: '1.65.1',
        registry: { name: 'npm-registry', version: null, integrity: null },
        yaml: { name: 'yaml', version: '2.0.0', integrity: 'sha512-eWFtbA==' },
      },
      registry: {
        cohortPackages: 'registry-only-exact-name-and-version',
        externalDependencies: 'selected-registry',
        resolution: 'package-manager-registry',
        url: 'https://registry.npmjs.org/',
        sourceCandidateTrustPolicyExclude:
          mode === 'source' ? [`${name}@${version}`] : [],
      },
      runIdentity,
    });
    receiptApi.bindSupplyChainEvidence(receipt, {
      closureSha256: fixtureClosureSha256,
      lockSha256: 'e'.repeat(64),
      registryMetadataSha256: 'f'.repeat(64),
      releaseManifestSha256: release.manifestSha256,
    });
    await createOperationalAcceptanceReceiptFixture({
      receipt,
      receiptApi,
      evidencePath: receiptPath.replace(
        /\.json$/u,
        '.operational-independence.json',
      ),
    });
    if (mode === 'published') {
      const closure = receipt.results.find(
        result => result.id === 'dependency-closure-audit',
      ).details.closureIdentities;
      closure[0].version = '1.0.1';
      receipt.binding.supplyChain.closureSha256 = sha256(
        canonicalJson(closure),
      );
    }
    fs.writeFileSync(receiptPath, JSON.stringify(receipt));
    return receipt;
  }
  const sourcePath = path.join(root, 'source.json');
  const publishedPath = path.join(root, 'published.json');
  const source = await writeReceipt('source', sourcePath);
  const sourceBytes = fs.readFileSync(sourcePath);
  let producedFailure;
  globalThis.releaseAcceptanceCliRelease = release;
  globalThis.releaseAcceptanceCliProfile = async options => {
    assert.equal(options.mode, 'published');
    const install = { cwd: project };
    options.runImpl(
      'pnpm',
      ['install', '--lockfile-only', '--frozen-lockfile'],
      install,
    );
    if (producedFailure === 'support') {
      options.runImpl('pnpm', ['install', '--frozen-lockfile'], install);
    }
    const published = await writeReceipt('published', options.outPath);
    if (producedFailure === 'runtime') {
      published.results.find(
        result => result.id === 'workerd-browser-mf',
      ).details.assertionCount = 0;
      fs.writeFileSync(options.outPath, JSON.stringify(published));
    }
    if (producedFailure === 'operational') {
      fs.rmSync(
        options.outPath.replace(/\.json$/u, '.operational-independence.json'),
      );
    }
    return published;
  };
  t.after(() => {
    delete globalThis.releaseAcceptanceCliRelease;
    delete globalThis.releaseAcceptanceCliProfile;
  });
  const modules = new Map([
    [
      new URL(
        '../lib/source-create-proof/release-manifest.mjs',
        import.meta.url,
      ).href,
      'export const readReleaseManifest = () => globalThis.releaseAcceptanceCliRelease;',
    ],
    [
      new URL(
        '../../ultramodern-production-readiness/published-create-proof/acceptance-profile.mjs',
        import.meta.url,
      ).href,
      'export const runAcceptanceProfile = options => globalThis.releaseAcceptanceCliProfile(options);',
    ],
    [
      new URL(
        '../../ultramodern-production-readiness/published-create-proof/process.mjs',
        import.meta.url,
      ).href,
      'export const run = () => {};',
    ],
  ]);
  const cli = new URL('../run-release-acceptance.mjs', import.meta.url);
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (context.parentURL !== cli.href) return resolved;
      const source = modules.get(resolved.url);
      return source
        ? {
            url: `data:text/javascript,${encodeURIComponent(source)}`,
            shortCircuit: true,
          }
        : resolved;
    },
  });
  t.after(() => hook.deregister());
  const { main, parseArgs } = await import(cli);
  const base = [
    '--manifest',
    path.join(root, 'manifest.json'),
    '--receipt',
    publishedPath,
    '--run-identity',
    runIdentity,
  ];
  const publishedArgs = ['--mode', 'published', ...base];
  assert.throws(() => parseArgs(publishedArgs), /--source-receipt .*required/u);
  assert.throws(
    () => parseArgs([...base, '--source-receipt', sourcePath]),
    /valid only there/u,
  );
  const project = path.join(root, parseArgs(base).projectName);
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(project, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { '@tanstack/react-router': '1.0.0' },
    }),
  );
  const argv = [...publishedArgs, '--source-receipt', sourcePath];
  assert.equal(await main(argv), 0);
  const published = JSON.parse(fs.readFileSync(publishedPath));
  assert.notEqual(
    published.binding.supplyChain.closureSha256,
    source.binding.supplyChain.closureSha256,
  );
  fs.rmSync(publishedPath);
  for (const [mutate, error] of [
    [
      receipt => {
        receipt.binding.runIdentity = 'different-run';
      },
      /run identity/u,
    ],
    [
      receipt => {
        receipt.binding.manifest.cohortDigest = '0'.repeat(64);
      },
      /strict release manifest/u,
    ],
    [
      receipt => {
        receipt.results.find(result => result.id === 'node-ssr').status =
          'not-run';
      },
      /did not pass/u,
    ],
  ]) {
    const bad = structuredClone(source);
    mutate(bad);
    fs.writeFileSync(sourcePath, JSON.stringify(bad));
    await assert.rejects(main(argv), error);
    assert.equal(fs.existsSync(publishedPath), false);
  }
  fs.writeFileSync(sourcePath, sourceBytes);
  const sourceEvidence = sourcePath.replace(
    /\.json$/u,
    '.operational-independence.json',
  );
  const operationalBytes = fs.readFileSync(sourceEvidence);
  fs.rmSync(sourceEvidence);
  await assert.rejects(
    main(argv),
    /Operational-independence evidence is missing/u,
  );
  assert.equal(fs.existsSync(publishedPath), false);
  fs.writeFileSync(sourceEvidence, operationalBytes);
  for (const [failure, error] of [
    ['runtime', /assertion count/u],
    ['operational', /Operational-independence evidence is missing/u],
  ]) {
    producedFailure = failure;
    await assert.rejects(main(argv), error);
  }

  await t.test(
    'missing support metadata blocks both frozen installation and continuation before a receipt is issued',
    async t => {
      producedFailure = 'support';
      const { OWNED_TEMP_DIR: _owned, ...env } = process.env;
      t.mock.property(process, 'env', { ...env, TMPDIR: project });
      const { spawnSync } = childProcess;
      const token = 'synthetic-coordinator-token';
      const child = t.mock.method(
        childProcess,
        'spawnSync',
        (command, args, options) => {
          assert.equal(options.cwd, project);
          assert.equal(options.env.GH_TOKEN, token);
          const result = spawnSync(command, args, {
            ...options,
            encoding: 'utf8',
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          assert.ifError(result.error);
          assert.match(result.stderr, /Support descriptor required/u);
          return result;
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        child.mock.restore();
        syncBuiltinESMExports();
      });
      const resume = [
        ...base,
        '--continue-from',
        'source-node',
        '--work-dir',
        root,
        '--prior-run-log',
        path.join(root, 'prior.log'),
      ];
      for (const args of [argv, resume]) {
        fs.rmSync(publishedPath, { force: true });
        await assert.rejects(
          main(args, { SUPPORT_ARTIFACT_GITHUB_TOKEN: token }),
          /Installed support importer admission failed/u,
        );
        assert.equal(fs.existsSync(publishedPath), false);
        assert.deepEqual(fs.readdirSync(project), ['package.json']);
      }
    },
  );
});
