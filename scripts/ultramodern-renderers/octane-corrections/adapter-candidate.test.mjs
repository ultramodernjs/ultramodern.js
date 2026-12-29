import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { packFiles } from '../native-artifacts/reconstruct.mjs';
import {
  assertCandidateSource,
  installedPackage,
  qualify,
} from './qualify.mjs';
import {
  lockedIntegrity,
  pinnedAdapterCandidate,
  qualifySharedCorePeer,
} from './qualify-shared-core-peer.mjs';
import {
  assertSharedCoreManifest,
  sharedCoreManifest,
} from './shared-core-peer.mjs';

const here = import.meta.dirname;
/** @param {import('node:test').TestContext} t */
const temporary = t => {
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(ownedTempDir, 'Use owned-temp-dir');
  const root = fs.mkdtempSync(path.join(ownedTempDir, 'adapter-candidate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
// JSON string preserves the exact 0.3.6 npm package.json bytes.
const upstream = JSON.parse(
  fs.readFileSync(
    path.join(here, 'octane-0.20.0/upstream-adapter-package.json'),
    'utf8',
  ),
);
const manifest = sharedCoreManifest(JSON.parse(upstream));
const neverRun = () => assert.fail('No process may start');
/** @param {{name:string, version:string}} value */
const archive = value =>
  packFiles(
    new Map([
      [
        'package.json',
        { bytes: Buffer.from(JSON.stringify(value)), mode: 0o644 },
      ],
    ]),
  );

test('the shared-core manifest binds adapter 0.3.6 to octane ^0.20.0 only', () => {
  assert.equal(manifest.version, '0.3.6');
  assertSharedCoreManifest(manifest);
  // Neither half of the tuple may drift independently.
  /** @type {Array<(m:typeof manifest)=>void>} */
  const mutations = [
    m => (m.peerDependencies['octane'] = '^0.18.0'),
    m => (m.version = '0.3.4'),
    m => (m.version = '0.3.5'),
    m => {
      m.version = '0.3.4';
      m.peerDependencies['octane'] = '^0.18.0';
    },
  ];
  for (const mutate of mutations) {
    const wrong = structuredClone(manifest);
    mutate(wrong);
    assert.throws(() => assertSharedCoreManifest(wrong));
  }
});

test('the 0.20.0 runtime build locks the same octane tarball the adapter pins', () => {
  const lock = fs.readFileSync(
    path.join(here, 'octane-0.20.0/runtime-build-pnpm-lock.yaml'),
    'utf8',
  );
  const { octane } = pinnedAdapterCandidate();
  assert.equal(lockedIntegrity(lock, 'octane', '0.20.0'), octane.integrity);
  assert.throws(() => lockedIntegrity(lock, 'octane', '0.18.0'));
  const entry = `  octane@0.20.0:\n    resolution: {integrity: ${octane.integrity}}\n`;
  assert.equal(
    lockedIntegrity(
      `packages:\n\n  'octane@0.20.0':\n    resolution: {integrity: ${octane.integrity}}\n`,
      'octane',
      '0.20.0',
    ),
    octane.integrity,
  );
  assert.throws(() =>
    lockedIntegrity(`packages:\n${entry}\n${entry}`, 'octane', '0.20.0'),
  );
});

test('the qualifier rejects old or mixed source releases before any process or fetch', async t => {
  const root = temporary(t);
  /** @param {string} octane @param {string} adapter */
  const tree = (octane, adapter) => {
    for (const [directory, name, version] of /** @type {const} */ ([
      ['packages/octane', 'octane', octane],
      ['packages/tanstack-router', '@octanejs/tanstack-router', adapter],
    ])) {
      fs.mkdirSync(path.join(root, directory), { recursive: true });
      fs.writeFileSync(
        path.join(root, directory, 'package.json'),
        JSON.stringify({ name, version }),
      );
    }
  };
  const pinned = pinnedAdapterCandidate();
  tree('0.20.0', '0.3.6');
  assertCandidateSource(root, pinned);
  for (const [octane, adapter] of /** @type {const} */ ([
    ['0.18.0', '0.3.4'],
    ['0.18.0', '0.3.6'],
    ['0.20.0', '0.3.4'],
  ])) {
    tree(octane, adapter);
    assert.throws(() => assertCandidateSource(root, pinned));
    await assert.rejects(
      qualify({
        work: root,
        sourceRoot: root,
        corrected: root,
        here,
        run: neverRun,
        disk: neverRun,
        register: neverRun,
        applyExactPatch: neverRun,
        verifyIntegrity: neverRun,
        assertSameLayout: neverRun,
      }),
      /source .* is not /,
    );
  }
});

test('shared-core controls reject old adapters and wrong Core before installing', t => {
  const work = temporary(t);
  const core = archive({ name: '@tanstack/router-core', version: '1.171.39' });
  /** @type {string[][]} */
  const calls = [];
  /** @param {string} _command @param {string[]} args */
  const run = (_command, args) => {
    calls.push(args);
    if (args[0] === '--version') return '12.31.0\n';
    assert.fail('Install must not start for a rejected tuple');
  };
  /** @param {{name:string, version:string}} value @param {Buffer} coreBytes */
  const attempt = (value, coreBytes) =>
    qualifySharedCorePeer({
      work,
      adapterBytes: archive(value),
      coreBytes,
      run,
      disk: neverRun,
      register: neverRun,
      pnpm: '/nonexistent/pnpm',
    });
  assert.throws(() => attempt({ ...manifest, version: '0.3.4' }, core));
  assert.throws(() =>
    attempt(
      manifest,
      archive({ name: '@tanstack/router-core', version: '1.171.34' }),
    ),
  );
  assert.throws(() =>
    attempt(
      manifest,
      archive({ name: '@tanstack/react-router', version: '1.171.39' }),
    ),
  );
  assert(calls.every(args => args[0] === '--version'));
  assert.equal(fs.readdirSync(work).length, 0);
});

test('the 0.20.0 shared-core install enforces strict peers without dependency overrides', t => {
  const work = temporary(t);
  const stopped = new Error('Stop before any real install');
  let installs = 0;
  assert.throws(
    () =>
      qualifySharedCorePeer({
        work,
        adapterBytes: archive(manifest),
        coreBytes: archive({
          name: '@tanstack/router-core',
          version: '1.171.39',
        }),
        pnpm: '/nonexistent/pnpm',
        disk: () => {},
        register: () => {},
        /** @param {string} command @param {string[]} args @param {string} root */
        run: (command, args, root) => {
          assert.equal(command, '/nonexistent/pnpm');
          if (args[0] === '--version') return '12.31.0\n';
          installs++;
          assert.equal(args[0], 'install');
          assert(args.includes('--strict-peer-dependencies'));
          assert(args.includes('--ignore-scripts'));
          assert(
            args.includes('--config.manage-package-manager-versions=false'),
          );
          assert.deepEqual(
            JSON.parse(
              fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
            ),
            {
              private: true,
              dependencies: {
                '@octanejs/tanstack-router': 'file:./adapter.tgz',
                '@tanstack/router-core': 'file:./core.tgz',
                octane: '0.20.0',
              },
            },
          );
          assert.equal(
            fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
            'packages: []\npackageImportMethod: clone-or-copy\nautoInstallPeers: false\n',
          );
          throw stopped;
        },
      }),
    error => error === stopped,
  );
  assert.equal(installs, 1);
});

test('dependency lookup resolves only operation-owned installations without exports maps', t => {
  const work = temporary(t);
  // Lookup without exports maps walks up to the operation-owned links.
  fs.mkdirSync(path.join(work, 'node_modules/octane'), { recursive: true });
  fs.writeFileSync(path.join(work, 'node_modules/octane/package.json'), '{}');
  fs.mkdirSync(path.join(work, 'packages/adapter'), { recursive: true });
  assert.equal(
    installedPackage(path.join(work, 'packages/adapter'), 'octane'),
    fs.realpathSync(path.join(work, 'node_modules/octane')),
  );
  assert.throws(() =>
    installedPackage(
      path.join(work, 'packages/adapter'),
      'octane-missing-for-test',
    ),
  );
});
