import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fixture as producerFixture } from './native-artifacts/fixtures.test-support.mjs';
import {
  integrity,
  manifestBytes,
  manifestFilename,
  sha256,
} from './native-artifacts/protocol.mjs';
import { packFiles } from './native-artifacts/reconstruct.mjs';
import { releaseBody } from './native-artifacts/transport.mjs';
import {
  assertNativeStartPeers,
  nativeFederationArtifacts,
  nativeFederationPackageRequests,
  nativeStartArchiveRequests,
  nativeStartSharedPeers,
  stageNativeFederationInputs,
} from './native-federation-inputs.mjs';

// Fabricated unit controls exercise admission and staging; they never qualify
// a release. Producer identities come from the owning protocol's test fixture.
const ownedDirectory = process.env['OWNED_TEMP_DIR'];
assert(ownedDirectory, 'Run these filesystem controls through owned-temp-dir');
const ownedRoot = ownedDirectory;
/**
 * @typedef {ReturnType<typeof producerFixture>} ProducerFixture
 * @typedef {ProducerFixture['descriptor']} Descriptor
 * @typedef {Descriptor['packages']['octane']} Artifact
 * @typedef {import('./native-federation-inputs.mjs').Transport} Transport
 * @typedef {import('./native-federation-inputs.mjs').Blocks} Blocks
 */
const startNames = [
  '@octanejs/tanstack-start',
  ...Object.keys(nativeStartSharedPeers),
];

/** @param {import('node:test').TestContext} t */
function renderer(t) {
  const root = fs.mkdtempSync(path.join(ownedRoot, 'native-input-control-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const producer = producerFixture();
  const { packages } = producer.descriptor;
  /** @type {string[]} */
  const requested = [];
  const rendererPackage = {
    sourceName: '@modern-js/renderer-octane',
    targetName: '@bleedingdev/modern-js-renderer-octane',
    packageJson: {
      name: '@bleedingdev/modern-js-renderer-octane',
      ultramodern: {
        sourceName: '@modern-js/renderer-octane',
        nativeArtifacts: producer.descriptor,
      },
      devDependencies: Object.fromEntries(
        Object.entries(packages).map(([name, item]) => [name, item.request]),
      ),
      peerDependencies: Object.fromEntries(
        Object.entries(packages).map(([name, item]) => [name, item.version]),
      ),
    },
  };
  /** @param {string} request */
  const fetchArtifact = request => {
    requested.push(path.basename(new URL(request).pathname));
    return producer.fetchArtifact(request);
  };
  return {
    root,
    producer,
    requested,
    rendererPackage,
    /** @param {string} directory @param {Transport} [options] */
    stage: (directory, options = {}) =>
      stageNativeFederationInputs({
        rendererPackage,
        directory: path.join(root, directory),
        readGithub: producer.readGithub,
        fetchArtifact,
        ...options,
      }),
  };
}

/** Republish one fabricated archive with a consistent manifest and release.
 * @param {ProducerFixture} producer
 * @param {string} name
 * @param {Buffer<ArrayBuffer>} bytes */
function republish(producer, name, bytes) {
  /** @type {Record<string,Artifact>} */
  const packages = producer.descriptor.packages;
  const item = packages[name];
  assert(item);
  producer.payloads.set(path.basename(new URL(item.request).pathname), bytes);
  item.integrity = integrity(bytes);
  const manifest = manifestBytes(producer.manifest);
  producer.payloads.set(manifestFilename, manifest);
  producer.descriptor.manifest.integrity = integrity(manifest);
  producer.evidence.release.body = releaseBody(producer.descriptor);
  for (const asset of producer.evidence.release.assets) {
    const payload = producer.payloads.get(asset.name);
    assert(payload);
    asset.digest = `sha256:${sha256(payload)}`;
  }
}
/** @param {{name:string,version:string,peerDependencies:Record<string,string>}} packageJson */
const pack = packageJson =>
  packFiles(
    new Map([
      [
        'package.json',
        { bytes: Buffer.from(JSON.stringify(packageJson)), mode: 0o644 },
      ],
    ]),
  );

test('shared native requests reject conflicting blocks and optional Start authority', () => {
  const name = '@tanstack/start-client-core';
  const request = 'https://example.test/client.tgz';
  assert.deepEqual(
    nativeFederationPackageRequests({
      dependencies: { [name]: request },
      devDependencies: { [name]: request },
    }),
    { [name]: request },
  );
  for (const shared of [
    '@tanstack/router-core',
    name,
    '@octanejs/tanstack-start',
  ])
    assert.throws(
      () =>
        nativeFederationPackageRequests({
          dependencies: { [shared]: request },
          devDependencies: { [shared]: '1.0.0' },
        }),
      /Conflicting native request/u,
    );
  for (const shared of startNames)
    assert.throws(
      () =>
        nativeFederationPackageRequests({
          optionalDependencies: { [shared]: request },
        }),
      /cannot be optional/u,
    );
});

test('stages the four authenticated producer archives from the packed renderer descriptor', async t => {
  const f = renderer(t);
  const filename = await f.stage('staged');
  /** @type {import('./native-federation-inputs.mjs').Inputs} */
  const inputs = JSON.parse(fs.readFileSync(filename, 'utf8'));
  /** @type {Record<string,Artifact>} */
  const packages = f.producer.descriptor.packages;
  assert.deepEqual(Object.keys(inputs).sort(), Object.keys(packages).sort());
  assert.deepEqual(
    f.requested.toSorted(),
    [...f.producer.payloads.keys()].toSorted(),
  );
  for (const [name, input] of Object.entries(inputs)) {
    const artifact = packages[name];
    assert(artifact);
    assert.equal(input.request, artifact.request);
    assert.equal(input.integrity, artifact.integrity);
    assert.deepEqual(
      fs.readFileSync(input.archivePath),
      f.producer.payloads.get(path.basename(input.archivePath)),
    );
  }
});

test('invalid native descriptors cannot start downloads or create staging files', async t => {
  const f = renderer(t);
  Object.assign(f.rendererPackage.packageJson.ultramodern.nativeArtifacts, {
    unexpected: true,
  });
  await assert.rejects(
    f.stage('invalid', {
      readGithub: () => assert.fail('must not authenticate'),
      fetchArtifact: () => assert.fail('must not fetch'),
    }),
    /native descriptor: unknown or missing fields/u,
  );
  assert.equal(fs.existsSync(path.join(f.root, 'invalid')), false);
});

test('typed producer v1 rejects any declared Start closure', t => {
  /** @type {(keyof Omit<Blocks,'peerDependenciesMeta'>)[]} */
  const blocks = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ];
  for (const name of startNames)
    for (const block of blocks) {
      /** @type {import('./native-federation-inputs.mjs').Renderer} */
      const candidate = structuredClone(renderer(t).rendererPackage);
      candidate.packageJson[block] = {
        ...candidate.packageJson[block],
        [name]: '1.0.0',
      };
      assert.throws(
        () => nativeFederationArtifacts(candidate),
        /does not qualify a Start closure|Native Start authority cannot be optional/u,
      );
    }
  const extra = structuredClone(renderer(t).rendererPackage);
  /** @type {Record<string,Artifact>} */
  const packages = extra.packageJson.ultramodern.nativeArtifacts.packages;
  const core = packages['@tanstack/router-core'];
  assert(core);
  packages['@tanstack/start-client-core'] = structuredClone(core);
  assert.throws(
    () => nativeFederationArtifacts(extra),
    /complete closed native cohort/u,
  );
});

test('explicit Start closure guards stay separate from the typed producer', () => {
  const base = 'https://github.com/BleedingDev/router/releases/download';
  const requests = {
    '@tanstack/router-core': `${base}/ultramodern-router-core-bbbbbbbbbbbb/tanstack-router-core-1.0.0.tgz`,
    '@tanstack/start-storage-context': `${base}/ultramodern-start-storage-cccccccccccc/tanstack-start-storage-context-1.0.0.tgz`,
    '@tanstack/start-client-core': `${base}/ultramodern-start-client-cccccccccccc/tanstack-start-client-core-1.0.0.tgz`,
    '@tanstack/start-server-core': `${base}/ultramodern-start-server-cccccccccccc/tanstack-start-server-core-1.0.0.tgz`,
  };
  assert.deepEqual(nativeStartArchiveRequests({ octane: '1.0.0' }), {});
  assert.deepEqual(
    nativeStartArchiveRequests({ ...requests, octane: '1.0.0' }),
    requests,
  );
  /** @type {Partial<typeof requests>} */
  const missing = { ...requests };
  delete missing['@tanstack/start-client-core'];
  assert.throws(
    () => nativeStartArchiveRequests(missing),
    /Incomplete native Start closure/u,
  );
  assert.throws(
    () =>
      nativeStartArchiveRequests({
        ...requests,
        '@tanstack/start-client-core': '1.0.0',
      }),
    /owning hosted/u,
  );
  const versions = {
    '@tanstack/router-core': '1.0.0',
    '@tanstack/start-storage-context': '1.0.0',
    '@tanstack/start-client-core': '1.0.0',
  };
  const client = () => ({
    name: '@tanstack/start-client-core',
    peerDependencies: {
      '@tanstack/router-core': '1.0.0',
      '@tanstack/start-storage-context': '1.0.0',
    },
  });
  assertNativeStartPeers(client(), versions);
  /** @type {[string,(packed:ReturnType<typeof client> & Blocks)=>void,RegExp][]} */
  const conflicts = [
    [
      'version',
      packed => {
        packed.peerDependencies['@tanstack/router-core'] = '2.0.0';
      },
      /selected exact shared/u,
    ],
    [
      'dependency',
      packed => {
        packed.dependencies = { '@tanstack/router-core': '1.0.0' };
      },
      /Expected values to be strictly equal/u,
    ],
    [
      'optional',
      packed => {
        packed.peerDependenciesMeta = {
          '@tanstack/router-core': { optional: true },
        };
      },
      /Expected "actual" to be strictly unequal/u,
    ],
  ];
  for (const [conflict, alter, error] of conflicts) {
    const packed = client();
    alter(packed);
    assert.throws(
      () => assertNativeStartPeers(packed, versions),
      error,
      conflict,
    );
  }
  assert.throws(
    () =>
      assertNativeStartPeers(client(), {
        '@tanstack/router-core': '1.0.0',
      }),
    /Missing shared Start authority/u,
  );
});

test('typed renderer owns exact peers without archive implementation edges', t => {
  const f = renderer(t);
  const { packages } = f.producer.descriptor;
  /** @type {import('./native-federation-inputs.mjs').Renderer} */
  const peerOnly = structuredClone(f.rendererPackage);
  delete peerOnly.packageJson.devDependencies;
  const admitted = nativeFederationArtifacts(peerOnly);
  assert.deepEqual(admitted, nativeFederationArtifacts(f.rendererPackage));
  assert.deepEqual(Object.keys(admitted).sort(), Object.keys(packages).sort());
  /** @param {(manifest:typeof f.rendererPackage.packageJson & Blocks)=>void} alter @param {RegExp} error */
  const rejects = (alter, error) => {
    const candidate = structuredClone(f.rendererPackage);
    alter(candidate.packageJson);
    assert.throws(() => nativeFederationArtifacts(candidate), error);
  };
  rejects(manifest => {
    manifest.dependencies = { octane: packages.octane.request };
  }, /implementation dependency/u);
  rejects(manifest => {
    manifest.dependencies = { octane: packages.octane.version };
  }, /Conflicting native request: octane/u);
  rejects(manifest => {
    manifest.optionalDependencies = { octane: packages.octane.request };
  }, /optional dependency/u);
  rejects(manifest => {
    manifest.devDependencies['octane'] = packages.octane.version;
  }, /octane differs from its packed renderer devDependencies request/u);
  rejects(manifest => {
    manifest.peerDependencies['octane'] = '0.0.1';
  }, /octane differs from its packed renderer peer/u);
  rejects(manifest => {
    delete manifest.peerDependencies['@tanstack/router-core'];
  }, /router-core differs from its packed renderer peer/u);
  rejects(manifest => {
    manifest.peerDependenciesMeta = {
      '@tanstack/router-core': { optional: true },
    };
  }, /shared core peer must be required/u);
});

test('rejects absent, incomplete, extra, foreign and non-canonical descriptors before staging', t => {
  const f = renderer(t);
  /** @param {(manifest:import('./native-federation-inputs.mjs').RendererManifest,descriptor:Omit<Descriptor,'producer'> & {producer?:Descriptor['producer'],packages:Record<string,Artifact>})=>void} alter */
  const rejects = alter => {
    const candidate = structuredClone(f.rendererPackage);
    alter(
      candidate.packageJson,
      candidate.packageJson.ultramodern.nativeArtifacts,
    );
    assert.throws(() => nativeFederationArtifacts(candidate));
  };
  rejects(manifest => {
    delete manifest.ultramodern.nativeArtifacts;
  });
  rejects((_, descriptor) => {
    delete descriptor.producer;
  });
  rejects((_, descriptor) => {
    /** @type {Partial<Descriptor['packages']>} */
    const packages = descriptor.packages;
    delete packages.octane;
  });
  rejects((_, descriptor) => {
    descriptor.packages['unexpected'] = descriptor.packages.octane;
  });
  rejects((_, descriptor) => {
    descriptor.protocol = 'ultramodern.native-artifacts.v0';
  });
  rejects((_, descriptor) => {
    descriptor.packages.octane.request =
      descriptor.packages.octane.request.replace('https:', 'http:');
  });
  rejects((_, descriptor) => {
    descriptor.packages.octane.request += '?download=true';
  });
  rejects((_, descriptor) => {
    descriptor.packages.octane.request =
      descriptor.packages.octane.upstream.request;
  });
  rejects((_, descriptor) => {
    descriptor.packages.octane.request =
      descriptor.packages.octane.request.replace(
        'ultramodernjs/ultramodern.js',
        'BleedingDev/octane',
      );
  });
  rejects((_, descriptor) => {
    descriptor.manifest.request = descriptor.packages.octane.request;
  });
  rejects((_, descriptor) => {
    descriptor.packages.octane.version = '0.0.1';
  });
});

for (const [failure, expected] of Object.entries({
  HTTP: /HTTP 503/u,
  bytes: /GitHub asset digest mismatch/u,
  identity: /another package identity/u,
  'router peer': /selected exact shared core/u,
}))
  test(`preserves the ${failure} failure and retires only partially staged outputs`, async t => {
    const f = renderer(t);
    const callerFile = path.join(f.root, 'caller-original');
    fs.writeFileSync(callerFile, 'preserve');
    /** @type {Record<string,Artifact>} */
    const packages = f.producer.descriptor.packages;
    const core = packages['@tanstack/router-core'];
    const router = packages['@octanejs/tanstack-router'];
    assert(core && router);
    const coreFile = new URL(core.request).pathname.split('/').at(-1);
    // The descriptor is fixed before staging starts; identity controls publish
    // consistent wrong bytes to prove the independent tar identity checks.
    if (failure === 'identity') {
      const bytes = f.producer.payloads.get(
        path.basename(
          new URL(f.producer.descriptor.packages.octane.request).pathname,
        ),
      );
      assert(bytes);
      republish(f.producer, '@tanstack/router-core', bytes);
    }
    if (failure === 'router peer')
      republish(
        f.producer,
        '@octanejs/tanstack-router',
        pack({
          name: '@octanejs/tanstack-router',
          version: router.version,
          peerDependencies: { '@tanstack/router-core': '0.0.1' },
        }),
      );
    /** @param {string} request */
    const fetchArtifact = async request => {
      f.requested.push(path.basename(new URL(request).pathname));
      if (new URL(request).pathname.endsWith(`/${coreFile}`)) {
        if (failure === 'HTTP')
          return new Response('unavailable', { status: 503 });
        if (failure === 'bytes') return new Response('altered bytes');
      }
      return f.producer.fetchArtifact(request);
    };
    const directory = path.join(f.root, 'staged');
    await assert.rejects(f.stage('staged', { fetchArtifact }), expected);
    assert.equal(fs.existsSync(directory), false);
    assert.equal(fs.readFileSync(callerFile, 'utf8'), 'preserve');
    assert(f.requested.includes(manifestFilename));
  });

for (const failure of ['attempt', 'manifest', 'assetDigest'])
  test(`admits producer archives only after authentication: ${failure}`, async t => {
    const f = renderer(t);
    if (failure === 'attempt') f.producer.evidence.run.run_attempt++;
    if (failure === 'manifest')
      f.producer.payloads.set(manifestFilename, Buffer.from('{}'));
    if (failure === 'assetDigest') {
      const [asset] = f.producer.evidence.release.assets;
      assert(asset);
      asset.digest = `sha256:${'0'.repeat(64)}`;
    }
    const directory = path.join(f.root, failure);
    await assert.rejects(f.stage(failure));
    assert.equal(fs.existsSync(directory), false);
  });

test('does not reuse or remove an existing caller directory', async t => {
  const f = renderer(t);
  const directory = path.join(f.root, 'existing');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'original'), 'preserve');
  await assert.rejects(
    f.stage('existing', {
      readGithub: () => assert.fail('must not authenticate'),
      fetchArtifact: () => assert.fail('must not fetch'),
    }),
    /EEXIST/u,
  );
  assert.equal(
    fs.readFileSync(path.join(directory, 'original'), 'utf8'),
    'preserve',
  );
});

test('interruption preserves its original error and removes only staged downloads', async t => {
  const f = renderer(t);
  const cancellation = new AbortController();
  const reason = new Error('owned staging interrupted');
  let calls = 0;
  const callerFile = path.join(f.root, 'caller-original');
  fs.writeFileSync(callerFile, 'preserve');
  const directory = path.join(f.root, 'interrupted');
  await assert.rejects(
    f.stage('interrupted', {
      signal: cancellation.signal,
      fetchArtifact: async request => {
        // The first fetch is the authenticated manifest; interrupt an archive.
        if (++calls === 3) {
          cancellation.abort(reason);
          cancellation.signal.throwIfAborted();
        }
        return f.producer.fetchArtifact(request);
      },
    }),
    error => error === reason,
  );
  assert.equal(calls, 3);
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.readFileSync(callerFile, 'utf8'), 'preserve');
});
