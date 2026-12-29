import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  packFiles,
  reconstructArtifact,
} from '../../ultramodern-artifacts/reconstruct.mjs';
import { releaseBody } from '../../ultramodern-artifacts/transport.mjs';
import {
  admittedSupportPackages,
  inputs,
  supportProtocol as p,
} from '../../ultramodern-support-artifacts/admitted-cohort.mjs';
import {
  authSupportDescriptor,
  verifyPackedSupportInputs,
  verifySupportInputs,
} from '../lib/support-artifact-inputs.mjs';

// Explicit synthetic GitHub producer/API evidence; never a hosted acceptance receipt.
// Archive bytes are REAL pinned npm inputs + the actual reviewed canonical patches.
// No installs/builds/qualification callbacks.
/**
 * @import {Owner, Manifest, Descriptor} from '../lib/support-artifact-inputs.mjs'
 * @typedef {{descriptor:Descriptor}} WithDescriptor
 * @typedef {ReturnType<typeof fixture>} Fixture
 * @typedef {Pick<Owner,'supportPackages'> & {role?:string,bytes:Owner['bytes'] | {name:string},packageJson?:Manifest}} MalformedOwner
 */
/** @type {string} */
let directory;
/** @type {Awaited<ReturnType<typeof reconstructArtifact>>} */
let canonical;
// The admission seam requires an owned scratch root in OWNED_TEMP_DIR. This
// suite creates its own under the OS temp dir and restores the caller's env.
const ownedTempKey = 'OWNED_TEMP_DIR';
const callerOwnedTempDir = process.env[ownedTempKey];
/** @type {Map<string,ArrayBuffer>} */
const upstreamBytes = new Map();
const R = '@tanstack/react-router';
const routerVersion = required(p.cohort[R]);
const source = 'a'.repeat(40);
const producer = {
  repository: p.repository,
  repositoryId: p.repositoryId,
  workflow: p.workflow,
  source,
  runId: 123,
  runAttempt: 2,
  tag: `support-artifacts-${source}-123-2`,
};
/** @param {string} url */
async function upstreamFetch(url) {
  assert(
    Object.values(inputs).some(input => input.upstream.request === url),
    `Unexpected upstream request ${url}`,
  );
  if (!upstreamBytes.has(url)) {
    const response = await fetch(url);
    assert(response.ok);
    upstreamBytes.set(url, await response.arrayBuffer());
  }
  return new Response(upstreamBytes.get(url));
}
before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'support-test-'));
  process.env[ownedTempKey] = directory;
  canonical = await reconstructArtifact({
    protocol: p,
    recipe: {
      packages: admittedSupportPackages(),
      qualifySource() {
        throw new Error('Consumer fixture must not qualify producer source');
      },
      qualifyPacked() {
        throw new Error('Consumer fixture must not qualify producer archives');
      },
    },
    producer,
    directory: path.join(directory, 'canonical'),
    fetchArtifact: upstreamFetch,
  });
});
after(() => {
  if (directory !== undefined)
    fs.rmSync(directory, { recursive: true, force: true });
  if (callerOwnedTempDir === undefined) delete process.env[ownedTempKey];
  else process.env[ownedTempKey] = callerOwnedTempDir;
});
/** @template T @param {T | undefined} value @returns {T} */
function required(value) {
  assert(value !== undefined, 'Missing fixture input');
  return value;
}
function fixture() {
  const manifest = structuredClone(canonical);
  const payloads = new Map(
    Object.entries(p.cohort).map(([name, version]) => {
      const filename = p.assetFilename(name, version);
      return [
        filename,
        fs.readFileSync(path.join(directory, 'canonical', filename)),
      ];
    }),
  );
  const repo = { id: p.repositoryId, full_name: p.repository };
  const run = {
    id: producer.runId,
    run_attempt: producer.runAttempt,
    repository: { ...repo },
    head_repository: { ...repo },
    head_sha: source,
    path: p.workflow,
    event: 'workflow_dispatch',
    head_branch: 'main-ultramodern',
    actor: { login: 'BleedingDev' },
    triggering_actor: { login: 'BleedingDev' },
    status: 'completed',
    conclusion: 'success',
  };
  const jobs = {
    total_count: 2,
    jobs: ['produce', 'qualify'].map(name => ({
      name,
      head_sha: source,
      status: 'completed',
      conclusion: 'success',
    })),
  };
  const ref = {
    ref: `refs/tags/${producer.tag}`,
    object: { type: 'commit', sha: source },
  };
  /** @type {string[]} */
  const downloads = [];
  function evidence() {
    const descriptor = p.descriptorFor(manifest);
    const owningPackages = [owner({ descriptor })];
    payloads.set(p.manifestFilename, p.manifestBytes(manifest));
    const release = {
      tag_name: producer.tag,
      target_commitish: source,
      draft: false,
      prerelease: false,
      html_url: `https://github.com/${p.repository}/releases/tag/${producer.tag}`,
      body: releaseBody({ protocol: p, descriptor }),
      assets: [...payloads].map(([name, bytes], index) => ({
        id: index + 1,
        name,
        state: 'uploaded',
        digest: `sha256:${p.sha256(bytes)}`,
        browser_download_url: p.releaseUrl(producer, name),
      })),
    };
    return { descriptor, owningPackages, release };
  }
  const f = {
    manifest,
    payloads,
    /** @param {string} filename */
    payload(filename) {
      return required(payloads.get(filename));
    },
    repo,
    run,
    jobs,
    ref,
    downloads,
    ...evidence(),
    seal() {
      Object.assign(f, evidence());
    },
    readGithub,
    fetchArtifact,
  };
  /** @param {string} route */
  async function readGithub(route) {
    const base = `/repos/${p.repository}`;
    /** @type {[string,unknown][]} */
    const entries = [
      [`/repositories/${p.repositoryId}`, f.repo],
      [`${base}/actions/runs/123/attempts/2`, f.run],
      [`${base}/actions/runs/123/attempts/2/jobs?per_page=100`, f.jobs],
      [`${base}/git/ref/tags/${producer.tag}`, f.ref],
      [`${base}/releases/tags/${producer.tag}`, f.release],
    ];
    const routes = new Map(entries);
    assert(routes.has(route), `Unexpected GitHub route ${route}`);
    return routes.get(route);
  }
  /** @param {string} url */
  async function fetchArtifact(url) {
    f.downloads.push(url);
    if (url.startsWith('https://registry.npmjs.org/'))
      return upstreamFetch(url);
    const entry = [...payloads].find(
      ([name]) => p.releaseUrl(producer, name) === url,
    );
    return new Response(entry?.[1] ?? 'missing', {
      status: entry !== undefined ? 200 : 404,
    });
  }
  return f;
}
/** @param {WithDescriptor} f @param {(manifest:Manifest)=>void} [mutate] @returns {Owner} */
function owner(f, mutate = () => {}) {
  const manifest = {
    name: '@unit/packed-owner',
    version: '1.0.0',
    ultramodern: { supportArtifacts: f.descriptor },
    dependencies: Object.fromEntries(
      Object.entries(f.descriptor.packages).map(([name, item]) => [
        name,
        item.request,
      ]),
    ),
    peerDependencies: { ...p.cohort },
  };
  mutate(manifest);
  return {
    bytes: packFiles(
      new Map([
        [
          'package.json',
          { bytes: Buffer.from(JSON.stringify(manifest)), mode: 0o644 },
        ],
      ]),
    ),
    role: 'root-direct',
    supportPackages: Object.keys(p.cohort),
  };
}
test('full byte-backed admission returns immutable canonical pins and checks packed owners', async () => {
  const f = fixture();
  const pins = await verifySupportInputs(f);
  assert.deepEqual(Object.keys(pins).sort(), Object.keys(p.cohort).sort());
  for (const [name, pin] of Object.entries(pins)) {
    assert.equal(pin.integrity, p.integrity(f.payload(pin.filename)));
    assert(f.downloads.includes(pin.request));
    assert(Object.isFrozen(pin) && Object.isFrozen(pin.upstream));
    assert.throws(() => {
      Object.assign(pin.upstream, { request: 'https://evil.invalid' });
    });
    assert.equal(pin.version, required(p.cohort[name]));
  }
  assert(Object.isFrozen(pins));
  assert(f.downloads.includes(f.descriptor.manifest.request));
});
/** @param {WithDescriptor} f */
function dtsOwner(f) {
  const name = 'rsbuild-plugin-dts';
  return {
    ...owner(f, manifest => {
      manifest.dependencies = {
        [name]: required(f.descriptor.packages[name]).request,
      };
      manifest.peerDependencies = { [name]: required(p.cohort[name]) };
    }),
    supportPackages: [name],
  };
}
test('DTS-only admission reconstructs the shipped archive and fetches only its inputs', async () => {
  const f = fixture();
  const name = 'rsbuild-plugin-dts';
  // Independent uncompressed tar digest from shipped run 44174451205.1.
  assert.equal(
    p.sha256(gunzipSync(f.payload(p.assetFilename(name, '1.0.7')))),
    '2a34a746890003c8b13e45375803a34fd3d7edd62a20dd0f9a52b9c2f2d42ba6',
  );
  const pins = await verifySupportInputs({
    ...f,
    owningPackages: [dtsOwner(f)],
  });
  assert.deepEqual(Object.keys(pins), [name]);
  assert(pins[name] !== undefined && inputs[name] !== undefined);
  assert.equal(pins[name].version, '1.0.7');
  assert.equal(pins[name].patchSha256, inputs[name].patchSha256);
  assert.deepEqual(
    new Set(f.downloads),
    new Set([
      f.descriptor.manifest.request,
      required(f.descriptor.packages[name]).request,
      inputs[name].upstream.request,
    ]),
  );
});
test('DTS-only admission rejects re-sealed tar padding even with identical files', async () => {
  const f = fixture();
  const name = 'rsbuild-plugin-dts';
  const filename = p.assetFilename(name, required(p.cohort[name]));
  const tar = gunzipSync(f.payload(filename));
  const bytes = gzipSync(Buffer.concat([tar, Buffer.alloc(512)]));
  f.payloads.set(filename, bytes);
  required(f.manifest.packages[name]).integrity = p.integrity(bytes);
  f.seal();
  await assert.rejects(
    verifySupportInputs({ ...f, owningPackages: [dtsOwner(f)] }),
    /canonical corrected archive authority: tar bytes mismatch/,
  );
});
test('validation-only or forged authority cannot admit pins', async () => {
  const f = fixture();
  await assert.rejects(
    verifyPackedSupportInputs({
      ...f,
      authority: { descriptor: f.descriptor },
    }),
    /Authenticated support authority required/,
  );
  await assert.rejects(
    verifySupportInputs({
      ...f,
      fetchArtifact: async () => new Response('not manifest'),
    }),
    /manifest integrity mismatch/,
  );
  const authority = await authSupportDescriptor(f);
  await assert.rejects(
    verifyPackedSupportInputs({ authority }),
    /Selected packed support owners required/,
  );
});
/** @type {Record<string,(f:Fixture)=>void>} */
const evidenceMutations = {
  source: f => {
    f.run.head_sha = 'b'.repeat(40);
  },
  attempt: f => {
    f.run.run_attempt++;
  },
  repository: f => {
    f.run.repository.id++;
  },
  'head repository': f => {
    f.run.head_repository.id++;
  },
  workflow: f => {
    f.run.path = '.github/workflows/native-renderer-artifacts.yml';
  },
  tag: f => {
    f.ref.object.sha = 'b'.repeat(40);
  },
  'failed qualification': f => {
    required(f.jobs.jobs[1]).conclusion = 'failure';
  },
  'missing asset': f => {
    f.release.assets.pop();
  },
  'extra asset': f => {
    f.release.assets.push({
      ...required(f.release.assets[0]),
      name: 'other.tgz',
    });
  },
  'asset digest': f => {
    required(f.release.assets[1]).digest = `sha256:${'0'.repeat(64)}`;
  },
  'manifest digest': f => {
    required(f.release.assets.find(a => a.name === p.manifestFilename)).digest =
      `sha256:${'0'.repeat(64)}`;
  },
};
for (const [label, mutate] of Object.entries(evidenceMutations))
  test(`rejects authenticated evidence mutation: ${label}`, async () => {
    const f = fixture();
    mutate(f);
    await assert.rejects(verifySupportInputs(f));
  });
/** @type {Record<string,(m:Manifest)=>void>} */
const packedOwnersMutations = {
  request: m => {
    required(m.dependencies)[R] = routerVersion;
  },
  peer: m => {
    required(m.peerDependencies)[R] = '^1.170.46';
  },
  missing: m => {
    delete required(m.dependencies)[R];
  },
  'conflicting dev authority': m => {
    m.devDependencies = { [R]: routerVersion };
  },
  optional: m => {
    m.peerDependenciesMeta = { [R]: { optional: true } };
  },
  descriptor: m => {
    required(m.ultramodern).supportArtifacts = { [R]: 'legacy' };
  },
};
for (const [label, mutate] of Object.entries(packedOwnersMutations))
  test(`packed owner rejects ${label}`, async () => {
    const f = fixture();
    await assert.rejects(
      verifySupportInputs({ ...f, owningPackages: [owner(f, mutate)] }),
    );
  });
test('authenticated transport may use another gzip provider but must preserve every canonical tar byte', async () => {
  const f = fixture();
  for (const [name, item] of Object.entries(f.manifest.packages)) {
    const filename = p.assetFilename(name, item.version);
    const original = f.payload(filename);
    const recompressed = gzipSync(gunzipSync(original), { level: 1 });
    assert(!recompressed.equals(original), 'Control must change encoded bytes');
    f.payloads.set(filename, recompressed);
    item.integrity = p.integrity(recompressed);
  }
  f.seal();
  const pins = await verifySupportInputs(f);
  for (const item of Object.values(pins))
    assert.equal(item.integrity, p.integrity(f.payload(item.filename)));
});

test('re-sealing gzip and metadata cannot hide changed canonical tar content', async () => {
  const f = fixture();
  const filename = p.assetFilename(R, routerVersion);
  const tar = gunzipSync(f.payload(filename));
  const source = Buffer.from('"@tanstack/router-core": "1.171.39"');
  const index = tar.indexOf(source);
  assert(index >= 0);
  tar[index + source.length - 2] = '8'.charCodeAt(0);
  const bytes = gzipSync(tar, { level: 1 });
  f.payloads.set(filename, bytes);
  required(f.manifest.packages[R]).integrity = p.integrity(bytes);
  f.seal();
  await assert.rejects(
    verifySupportInputs(f),
    /canonical corrected archive authority: tar bytes mismatch/,
  );
});

test('transport corruption with unchanged descriptor fails SHA512, and abort is honored', async () => {
  const f = fixture();
  f.payloads.set(p.assetFilename(R, routerVersion), Buffer.from('corrupt'));
  await assert.rejects(verifySupportInputs(f), /SHA512 mismatch/);
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(
    verifySupportInputs({ ...fixture(), signal: controller.signal }),
    /cancelled/,
  );
});

test('a partial root must still host every selected framework peer', async () => {
  const f = fixture();
  const packed = owner(f, manifest => {
    manifest.dependencies = {
      [R]: required(f.descriptor.packages[R]).request,
    };
    manifest.peerDependencies = { [R]: routerVersion };
  });
  packed.supportPackages = [R];
  await assert.rejects(
    verifySupportInputs({ ...f, owningPackages: [packed, frameworkOwner(f)] }),
    /requires a selected direct host/,
  );
});

test('authenticated descriptor is a frozen snapshot, not mutable caller authority', async () => {
  const f = fixture();
  const authority = await authSupportDescriptor(f);
  required(f.descriptor.packages[R]).request =
    'https://evil.invalid/substitute.tgz';
  assert(Object.isFrozen(authority.descriptor.packages[R]));
  const pins = await verifyPackedSupportInputs({
    authority,
    owningPackages: f.owningPackages,
    fetchArtifact: f.fetchArtifact,
  });
  assert(pins[R] !== undefined);
  assert.equal(pins[R].request, required(canonical.packages[R]).request);
});

// pnpm12.21 blockExoticSubdeps rejects a framework's transitive URL even when
// the root has the identical direct URL. Framework peers and root authorities
// therefore have distinct contracts, exercised through actual packed bytes.
test('framework semver peers need no implementation URL', async () => {
  const f = fixture();
  const packed = frameworkOwner(f);
  const pins = await verifySupportInputs({ ...f, owningPackages: [packed] });
  assert(pins[R] !== undefined);
  assert.equal(pins[R].version, routerVersion);
});

test('root direct URL authority does not need redundant peers', async () => {
  const f = fixture();
  const packed = owner(f, manifest => {
    delete manifest.peerDependencies;
  });
  const pins = await verifySupportInputs({ ...f, owningPackages: [packed] });
  assert(pins[R] !== undefined);
  assert.equal(pins[R].request, required(f.descriptor.packages[R]).request);
});

test('ambiguous packed input has no default role', async () => {
  const f = fixture();
  const packed = owner(f);
  /** @type {Partial<Owner>} */
  const ambiguous = packed;
  delete ambiguous.role;
  await assert.rejects(verifySupportInputs({ ...f, owningPackages: [packed] }));
});

/** @param {WithDescriptor} f @param {(manifest:Manifest)=>void} [mutate] */
function frameworkOwner(f, mutate = () => {}) {
  const packed = owner(f, manifest => {
    delete manifest.dependencies;
    mutate(manifest);
  });
  packed.role = 'framework-peer';
  return packed;
}

/** @type {Record<string,(m:Manifest,f:Fixture)=>void>} */
const frameworkPeersMutations = {
  'URL runtime dependency': (m, f) => {
    m.dependencies = { [R]: required(f.descriptor.packages[R]).request };
  },
  'semver runtime dependency': m => {
    m.dependencies = { [R]: routerVersion };
  },
  'optional URL dependency': (m, f) => {
    m.optionalDependencies = {
      [R]: required(f.descriptor.packages[R]).request,
    };
  },
  'missing peer': m => {
    delete required(m.peerDependencies)[R];
  },
  'range peer': m => {
    required(m.peerDependencies)[R] = '^1.170.46';
  },
  'URL peer': (m, f) => {
    required(m.peerDependencies)[R] = required(
      f.descriptor.packages[R],
    ).request;
  },
  'optional peer': m => {
    m.peerDependenciesMeta = { [R]: { optional: true } };
  },
  'wrong dev URL': m => {
    m.devDependencies = { [R]: 'https://evil.invalid/router.tgz' };
  },
  'range dev request': m => {
    m.devDependencies = { [R]: '^1.170.46' };
  },
  'mixed descriptor': m => {
    m.ultramodern = {
      supportArtifacts: { protocol: 'ultramodern.native-artifacts.v1' },
    };
  },
  'missing descriptor': m => {
    delete m.ultramodern;
  },
};
for (const [label, mutate] of Object.entries(frameworkPeersMutations))
  test(`framework-peer rejects ${label} even beside a valid root`, async () => {
    const f = fixture();
    const framework = frameworkOwner(f, manifest => mutate(manifest, f));
    await assert.rejects(
      verifySupportInputs({ ...f, owningPackages: [owner(f), framework] }),
    );
  });

test('framework dev-only exact URL or version is not required as a shipping dependency', async () => {
  const f = fixture();
  for (const request of [
    required(f.descriptor.packages[R]).request,
    routerVersion,
  ]) {
    const framework = frameworkOwner(f, manifest => {
      manifest.devDependencies = { [R]: request };
      delete required(manifest.peerDependencies)[R];
    });
    const pins = await verifySupportInputs({
      ...f,
      owningPackages: [framework],
    });
    assert(pins[R] !== undefined);
    assert.equal(pins[R].request, required(f.descriptor.packages[R]).request);
  }
});

/** @type {Record<string,(m:Manifest)=>void>} */
const rootsMutations = {
  'optional-only selection': m => {
    m.optionalDependencies = required(m.dependencies);
    delete m.dependencies;
  },
  'optional duplicate': m => {
    m.optionalDependencies = { [R]: required(required(m.dependencies)[R]) };
  },
  'missing descriptor': m => {
    delete m.ultramodern;
  },
};
for (const [label, mutate] of Object.entries(rootsMutations))
  test(`root-direct rejects ${label}`, async () => {
    const f = fixture();
    await assert.rejects(
      verifySupportInputs({ ...f, owningPackages: [owner(f, mutate)] }),
    );
  });

test('root-direct accepts exact dev authority without imposing framework peers', async () => {
  const f = fixture();
  const root = owner(f, manifest => {
    manifest.devDependencies = required(manifest.dependencies);
    delete manifest.dependencies;
    delete manifest.peerDependencies;
  });
  assert.deepEqual(
    Object.keys(
      await verifySupportInputs({ ...f, owningPackages: [root] }),
    ).sort(),
    Object.keys(p.cohort).sort(),
  );
});

for (const role of ['framework-peer', 'root-direct'])
  test(`${role} rejects concealed support edges`, async () => {
    const f = fixture();
    const packed = role === 'framework-peer' ? frameworkOwner(f) : owner(f);
    packed.supportPackages = [R];
    await assert.rejects(
      verifySupportInputs({ ...f, owningPackages: [packed] }),
      /undeclared owner edge/,
    );
  });

test('only the owning Effect integration may declare a descriptor-bound optional peer', async () => {
  const f = fixture();
  const name = '@effect/opentelemetry';
  const framework = frameworkOwner(f, manifest => {
    manifest.peerDependencies = { [name]: required(p.cohort[name]) };
    manifest.peerDependenciesMeta = { [name]: { optional: true } };
  });
  framework.supportPackages = [name];
  const pins = await verifySupportInputs({
    ...f,
    owningPackages: [owner(f), framework],
  });
  assert(pins[name] !== undefined);
  assert.equal(
    pins[name].request,
    required(f.descriptor.packages[name]).request,
  );
  await assert.rejects(
    verifySupportInputs({ ...f, owningPackages: [framework] }),
    /Effect.*direct|direct.*Effect/,
  );
});

/** @type {Record<string,(packed:MalformedOwner)=>void>} */
const boundaryMutations = {
  'unknown role': packed => {
    packed.role = 'source-build';
  },
  'manifest projection': packed => {
    packed.packageJson = { peerDependencies: p.cohort };
  },
  'manifest instead of bytes': packed => {
    packed.bytes = { name: '@unit/projected' };
  },
  'duplicate ownership': packed => {
    packed.supportPackages.push(R);
  },
  'unknown ownership': packed => {
    packed.supportPackages.push('octane');
  },
};
for (const [label, mutate] of Object.entries(boundaryMutations))
  test(`closed packed boundary rejects ${label}`, async () => {
    const f = fixture();
    const packed = owner(f);
    mutate(packed);
    await assert.rejects(
      verifySupportInputs({ ...f, owningPackages: [packed] }),
    );
  });
