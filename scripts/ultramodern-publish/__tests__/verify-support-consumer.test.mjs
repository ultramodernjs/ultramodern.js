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
  inspectSupportTarball,
  supportProtocol as p,
} from '../../ultramodern-support-artifacts/admitted-cohort.mjs';
import { inspectNpmTarball } from '../lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import {
  parseSupportConsumerArgs,
  verifySupportConsumer,
} from '../verify-support-consumer.mjs';

// SYNTHETIC GitHub evidence and installed layout, NOT hosted/normal-install or
// strict-policy acceptance. Actual authenticated pinned npm bytes + reviewed
// patches; no fake pins, package execution, installs, or qualification callbacks.
/** @type {string} */
let directory;
/** @type {Awaited<ReturnType<typeof reconstructArtifact>>} */
let canonical;
const actualUpstream = new Map();
// The admission seam requires an owned scratch root in OWNED_TEMP_DIR. This
// suite creates its own under the OS temp dir and restores the caller's env.
const ownedTempKey = 'OWNED_TEMP_DIR';
const callerOwnedTempDir = process.env[ownedTempKey];
const upstreamContracts = [
  {
    name: 'webpack',
    version: '5.112.2',
    request: 'https://registry.npmjs.org/webpack/-/webpack-5.112.2.tgz',
    integrity:
      'sha512-B2tp1LI9D8GVpPDqprdt12ukTkXXahj9MzqSWJq4faSPgOUM7CdZaGAB6HrL/8E6UwbBpdj4vzWDbKoFnVoU6g==',
  },
  {
    name: 'events',
    version: '3.3.0',
    request: 'https://registry.npmjs.org/events/-/events-3.3.0.tgz',
    integrity:
      'sha512-mQw+2fkQbALzQ7V0MY0IqdnXNOeTtP4r0lN9z7AAawCXgqea7bDii20AYrIBrFd/Hx0M2Ocz6S111CaFkUcb0Q==',
  },
  {
    name: 'terser',
    version: '5.51.2',
    request: 'https://registry.npmjs.org/terser/-/terser-5.51.2.tgz',
    integrity:
      'sha512-bWnjSNscmuI+GJze6ZupnHP8G/cTcsJF+bXCeQknk2SHQsgbNJnLrqiH9jZ2W4STPVXH2mDKKRX3iwPhc9Cn/Q==',
  },
  {
    name: '@tanstack/react-router-ssr-query',
    version: '1.167.3',
    request:
      'https://registry.npmjs.org/@tanstack/react-router-ssr-query/-/react-router-ssr-query-1.167.3.tgz',
    integrity:
      'sha512-HA0pxuPuhU+rwoe+z1Xcbytuoo6ZbcROpgNgNSm38s3/hGLmgzOBLzDg+Vyx6ex26QilnPbZ+5Ypet5mImm9bQ==',
  },
  {
    name: '@rstest/adapter-rsbuild',
    version: '0.12.6',
    request:
      'https://registry.npmjs.org/@rstest/adapter-rsbuild/-/adapter-rsbuild-0.12.6.tgz',
    integrity:
      'sha512-Dj4i3h8ttF3Aq8U+ZotlNMK0Od4CN7SUJyHkQvwnjBP3Q/czGmgS1fDN5jlwFqDgkUTrpkQAjrhhi/m7fD4H7w==',
  },
];
const upstream = new Map();
// The active v4 runtime support input; its fork owner is plugin-tanstack.
const R = '@tanstack/react-router';
const routerVersion = required(p.cohort[R]);
const producer = {
  repository: p.repository,
  repositoryId: p.repositoryId,
  workflow: p.workflow,
  source: 'a'.repeat(40),
  runId: 123,
  runAttempt: 2,
  tag: `support-artifacts-${'a'.repeat(40)}-123-2`,
};
/** @type {typeof fetch} */
const npmFetch = async url => {
  assert(typeof url === 'string');
  assert(
    Object.values(inputs).some(input => input.upstream.request === url),
    `Unexpected npm URL ${url}`,
  );
  if (!upstream.has(url)) {
    const response = await fetch(url);
    assert(response.ok);
    upstream.set(url, Buffer.from(await response.arrayBuffer()));
  }
  return new Response(upstream.get(url));
};
before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-support-'));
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
    fetchArtifact: npmFetch,
    signal: new AbortController().signal,
  });
  for (const input of upstreamContracts) {
    const response = await fetch(input.request);
    assert(response.ok);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(p.integrity(bytes), input.integrity);
    const packed = inspectNpmTarball(bytes);
    assert.equal(packed.packageJson.name, input.name);
    assert.equal(packed.packageJson.version, input.version);
    actualUpstream.set(input.name, packed);
  }
});
after(() => {
  if (directory !== undefined)
    fs.rmSync(directory, { recursive: true, force: true });
  if (callerOwnedTempDir === undefined) delete process.env[ownedTempKey];
  else process.env[ownedTempKey] = callerOwnedTempDir;
});
/** @param {string} dir @param {object} manifest */
function writeManifest(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
}
/** @template T @param {T | undefined} value @returns {T} */
function required(value) {
  assert(value !== undefined, 'Missing fixture input');
  return value;
}
/** @param {ReadonlyMap<string, Buffer>} contents @param {string} filename */
function fileBytes(contents, filename) {
  const bytes = contents.get(filename);
  assert(bytes !== undefined, `Missing packed file: ${filename}`);
  return bytes;
}
/** @param {Buffer} bytes @param {string} dir */
function unpack(bytes, dir) {
  const packed = inspectSupportTarball(bytes);
  for (const file of packed.files) {
    const absolute = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, fileBytes(packed.fileContents, file.path), {
      mode: file.mode & 0o777,
    });
    fs.chmodSync(absolute, file.mode & 0o777);
  }
}
function fixture(selected = [R]) {
  const root = fs.mkdtempSync(path.join(directory, 'consumer-'));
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
  function seal() {
    const descriptor = p.descriptorFor(manifest);
    payloads.set(p.manifestFilename, p.manifestBytes(manifest));
    const release = {
      tag_name: producer.tag,
      target_commitish: producer.source,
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
    return { descriptor, release };
  }
  let sealed = seal();
  /** @type {{
   * name: string, version: string,
   * ultramodern: {supportArtifacts: typeof sealed.descriptor},
   * devDependencies: Record<string, string>, dependencies?: Record<string, string>
   * }} */
  const rootManifest = {
    name: '@synthetic/consumer',
    version: '1.0.0',
    ultramodern: { supportArtifacts: sealed.descriptor },
    devDependencies: Object.fromEntries(
      selected.map(name => [
        name,
        required(sealed.descriptor.packages[name]).request,
      ]),
    ),
  };
  const save = () => writeManifest(root, rootManifest);
  save();
  for (const name of selected) {
    const bytes = fileBytes(
      payloads,
      p.assetFilename(name, required(p.cohort[name])),
    );
    unpack(bytes, path.join(root, 'node_modules', name));
  }
  const repo = { id: p.repositoryId, full_name: p.repository };
  /** @param {string} route */
  const readGithub = async route => {
    const base = `/repos/${p.repository}`;
    const routes = {
      [`/repositories/${p.repositoryId}`]: repo,
      [`${base}/actions/runs/123/attempts/2`]: {
        id: 123,
        run_attempt: 2,
        repository: repo,
        head_repository: repo,
        head_sha: producer.source,
        path: p.workflow,
        event: 'workflow_dispatch',
        head_branch: 'main-ultramodern',
        actor: { login: 'BleedingDev' },
        triggering_actor: { login: 'BleedingDev' },
        status: 'completed',
        conclusion: 'success',
      },
      [`${base}/actions/runs/123/attempts/2/jobs?per_page=100`]: {
        total_count: 2,
        jobs: ['produce', 'qualify'].map(name => ({
          name,
          head_sha: producer.source,
          status: 'completed',
          conclusion: 'success',
        })),
      },
      [`${base}/git/ref/tags/${producer.tag}`]: {
        ref: `refs/tags/${producer.tag}`,
        object: { type: 'commit', sha: producer.source },
      },
      [`${base}/releases/tags/${producer.tag}`]: sealed.release,
    };
    assert(
      Object.hasOwn(routes, route),
      `Unexpected synthetic GitHub route ${route}`,
    );
    return routes[route];
  };
  /** @type {typeof fetch} */
  const fetchArtifact = async input => {
    const url =
      typeof input === 'string'
        ? input
        : 'url' in input
          ? input.url
          : input.href;
    if (url.startsWith('https://registry.npmjs.org/')) return npmFetch(url);
    const item = [...payloads].find(
      ([name]) => p.releaseUrl(producer, name) === url,
    );
    return new Response(item?.[1] ?? 'missing', {
      status: item !== undefined ? 200 : 404,
    });
  };
  /** @param {string} name @param {Record<string,string>} peers */
  const framework = (name, peers, extra = {}) => {
    const dir = path.join(root, 'node_modules', name);
    writeManifest(dir, {
      name,
      version: '1.0.0',
      exports: { '.': './entry.cjs' },
      ultramodern: { supportArtifacts: sealed.descriptor },
      peerDependencies: peers,
      ...extra,
    });
    // If this module were executed, every passing fixture would fail.
    fs.writeFileSync(
      path.join(dir, 'entry.cjs'),
      'throw new Error("UNTRUSTED RUNTIME EXECUTED");',
    );
    rootManifest.dependencies ??= {};
    rootManifest.dependencies[name] = '1.0.0';
    save();
    return dir;
  };
  return {
    root,
    signal: new AbortController().signal,
    manifest,
    payloads,
    rootManifest,
    save,
    readGithub,
    fetchArtifact,
    framework,
    get descriptor() {
      return sealed.descriptor;
    },
    get release() {
      return sealed.release;
    },
    seal() {
      sealed = seal();
    },
  };
}

test('one selected runtime: real full archive bytes and physical owner peer; immutable static receipt', async () => {
  const f = fixture();
  const owner = f.framework('@synthetic/renderer', {
    [R]: routerVersion,
  });
  const receipt = await verifySupportConsumer(f);
  assert.deepEqual(receipt.selectedPackages, [R]);
  const [runtime] = receipt.packages;
  assert(runtime);
  assert.equal(
    runtime.files,
    inspectSupportTarball(
      fileBytes(f.payloads, p.assetFilename(R, routerVersion)),
    ).fileCount,
  );
  assert.equal(
    runtime.directory,
    fs.realpathSync(path.join(f.root, 'node_modules', R)),
  );
  assert(
    receipt.resolutions.some(item => item.owner === owner && item.name === R),
  );
  assert(Object.isFrozen(runtime));
  assert(runtime.entry);
  fs.appendFileSync(runtime.entry, '\n ');
  await assert.rejects(verifySupportConsumer(f), /installed bytes differ/);
});
test('the complete cohort or dev-only tools do not force public Redis/rstest peers', async () => {
  const f = fixture(Object.keys(p.cohort));
  f.framework(
    '@synthetic/renderer',
    { [R]: routerVersion },
    {
      devDependencies: {
        '@rstest/core': required(p.cohort['@rstest/core']),
        'ioredis-mock': required(p.cohort['ioredis-mock']),
      },
    },
  );
  f.framework(
    '@synthetic/bff',
    { '@effect/opentelemetry': required(p.cohort['@effect/opentelemetry']) },
    { peerDependenciesMeta: { '@effect/opentelemetry': { optional: true } } },
  );
  const compiler = f.framework('@synthetic/compiler', {
    'rsbuild-plugin-dts': required(p.cohort['rsbuild-plugin-dts']),
  });
  const receipt = await verifySupportConsumer(f);
  assert.deepEqual(
    receipt.packages.map(item => item.name).sort(),
    Object.keys(p.cohort).sort(),
  );
  assert(
    receipt.resolutions.some(
      item => item.name === 'rsbuild-plugin-dts' && item.owner === compiler,
    ),
  );
  const types = receipt.packages.find(
    item => item.name === '@types/ioredis-mock',
  );
  assert(types?.entry);
  assert(types.entry.endsWith('package.json'));
  assert(
    receipt.resolutions.some(
      item =>
        item.name === '@effect/opentelemetry' && item.owner.endsWith('/bff'),
    ),
  );
  const tools = fixture([
    '@rstest/core',
    'ioredis-mock',
    '@types/ioredis-mock',
    'rsbuild-plugin-dts',
  ]);
  assert.deepEqual(
    (await verifySupportConsumer(tools)).packages.map(item => item.name).sort(),
    [
      '@rstest/core',
      '@types/ioredis-mock',
      'ioredis-mock',
      'rsbuild-plugin-dts',
    ],
  );
});
test('correct bytes in a private duplicate still reject physical peer mismatch', async () => {
  const f = fixture();
  const owner = f.framework('@synthetic/renderer', {
    [R]: routerVersion,
  });
  unpack(
    fileBytes(f.payloads, p.assetFilename(R, routerVersion)),
    path.join(owner, 'node_modules', R),
  );
  await assert.rejects(verifySupportConsumer(f), /wrong physical peer/);
});
/** @type {Array<[string, (subject: ReturnType<typeof fixture> & {selectedPackages?: string[]}) => void, RegExp]>} */
const rejectionCases = [
  [
    'missing descriptor',
    f => {
      assert(Reflect.deleteProperty(f, 'descriptor'));
    },
    /descriptor required/,
  ],
  [
    'uninstalled',
    f =>
      fs.rmSync(path.join(f.root, 'node_modules', R), {
        recursive: true,
      }),
    /Cannot find module/,
  ],
  [
    'wrong root URL',
    f => {
      f.rootManifest.devDependencies[R] = 'https://evil.invalid/a.tgz';
      f.save();
    },
    /differs from support request/,
  ],
  [
    'root semver projection',
    f => {
      f.rootManifest.devDependencies[R] = routerVersion;
      f.save();
    },
    /differs from support request/,
  ],
  [
    'wrong owner peer',
    f => {
      f.framework('@synthetic/renderer', { [R]: '99.0.0' });
    },
    /wrong framework peer/,
  ],
  [
    'private correction dependency',
    f => {
      f.framework(
        '@synthetic/renderer',
        {},
        {
          dependencies: {
            [R]: required(f.descriptor.packages[R]).request,
          },
        },
      );
    },
    /private correction dependency/,
  ],
  [
    'missing optional OTel host',
    f => {
      f.framework(
        '@synthetic/bff',
        {
          '@effect/opentelemetry': required(p.cohort['@effect/opentelemetry']),
        },
        {
          peerDependenciesMeta: { '@effect/opentelemetry': { optional: true } },
        },
      );
    },
    /requires a selected direct host/,
  ],
  [
    'extra file',
    f => fs.writeFileSync(path.join(f.root, 'node_modules', R, 'extra.js'), ''),
    /unexpected installed file/,
  ],
  [
    'mode change',
    f =>
      fs.chmodSync(path.join(f.root, 'node_modules', R, 'package.json'), 0o600),
    /mode differs/,
  ],
  [
    'exports mutation',
    f => {
      const file = path.join(f.root, 'node_modules', R, 'package.json');
      const m = JSON.parse(fs.readFileSync(file, 'utf8'));
      m.exports['./evil'] = './dist/esm/index.js';
      fs.writeFileSync(file, JSON.stringify(m));
    },
    /installed bytes differ/,
  ],
  [
    'unknown selection',
    f => {
      f.selectedPackages = ['react'];
    },
    /Unknown selected/,
  ],
  [
    'duplicate selection',
    f => {
      f.selectedPackages = [R, R];
    },
    /Duplicate selected/,
  ],
  [
    'empty selection',
    f => {
      f.selectedPackages = [];
    },
    /Nonempty selected/,
  ],
  [
    'wrong GitHub SHA256',
    f => {
      const asset = f.release.assets.find(
        a => a.name === p.assetFilename(R, routerVersion),
      );
      assert(asset);
      asset.digest = `sha256:${'0'.repeat(64)}`;
    },
    /GitHub asset digest mismatch/,
  ],
  [
    'wrong descriptor URL',
    f => {
      required(f.descriptor.packages[R]).request =
        'https://evil.invalid/archive.tgz';
    },
    /canonical request/,
  ],
];
for (const [label, mutate, pattern] of rejectionCases)
  test(`rejects ${label}`, async () => {
    const f = fixture();
    mutate(f);
    await assert.rejects(verifySupportConsumer(f), pattern);
  });
test('explicit selected names cannot skip another actual direct support input', async () => {
  const f = fixture([R, '@rstest/core']);
  await assert.rejects(
    verifySupportConsumer({ ...f, selectedPackages: [R] }),
    /omit actual direct/,
  );
});
test('matching installed and re-sealed release bytes cannot bypass canonical tar verification', async () => {
  const g = fixture();
  const filename = p.assetFilename(R, routerVersion);
  const archive = inspectSupportTarball(fileBytes(g.payloads, filename));
  const files = new Map(
    archive.files.map(file => [
      file.path,
      { bytes: fileBytes(archive.fileContents, file.path), mode: file.mode },
    ]),
  );
  files.set('extra.js', { bytes: Buffer.from('evil'), mode: 0o644 });
  const bytes = packFiles(files);
  g.payloads.set(filename, bytes);
  assert(R in g.manifest.packages);
  const runtimePackage = g.manifest.packages[R];
  assert(
    runtimePackage !== null &&
      typeof runtimePackage === 'object' &&
      'integrity' in runtimePackage,
  );
  runtimePackage.integrity = p.integrity(bytes);
  g.seal();
  g.rootManifest.ultramodern.supportArtifacts = g.descriptor;
  g.save();
  unpack(bytes, path.join(g.root, 'node_modules', R));
  await assert.rejects(verifySupportConsumer(g), /tar bytes mismatch/);
});
test('CLI requires root/descriptor and exposes no policy override/skip', () => {
  assert.deepEqual(
    parseSupportConsumerArgs([
      '--root',
      '/consumer',
      '--descriptor',
      '/descriptor.json',
      '--select',
      `${R},@rstest/core`,
    ]),
    {
      root: '/consumer',
      descriptorPath: '/descriptor.json',
      selectedPackages: [R, '@rstest/core'],
    },
  );
  for (const argv of [
    [],
    ['--root', '/a'],
    ['--root', '/a', '--descriptor', '/b', '--skip', R],
    ['--root', '/a', '--root', '/b', '--descriptor', '/c'],
  ])
    assert.throws(() => parseSupportConsumerArgs(argv));
});

test('follows public framework aliases and import-only intermediates, not dependency-history guesses', async () => {
  const f = fixture();
  const renderer = f.framework('@synthetic/renderer', {
    [R]: routerVersion,
  });
  assert(f.rootManifest.dependencies);
  delete f.rootManifest.dependencies['@synthetic/renderer'];
  fs.symlinkSync(renderer, path.join(f.root, 'node_modules/alias'));
  const importer = path.join(f.root, 'node_modules/import-only');
  writeManifest(importer, {
    name: 'import-only',
    version: '1.0.0',
    exports: { '.': { import: './entry.mjs' } },
    dependencies: { alias: 'npm:@synthetic/renderer@1.0.0' },
  });
  fs.writeFileSync(
    path.join(importer, 'entry.mjs'),
    'throw new Error("DO NOT EXECUTE");',
  );
  assert(f.rootManifest.dependencies);
  f.rootManifest.dependencies['import-only'] = '1.0.0';
  f.save();
  const receipt = await verifySupportConsumer(f);
  assert(receipt.owners.some(owner => owner.directory === renderer));
});
for (const [request, catalog] of [
  ['catalog:', 'catalog'],
  ['catalog:ultramodern', 'catalogs:\n  ultramodern'],
]) {
  test(`resolves renamed installed framework owners through ${request}`, async () => {
    const f = fixture();
    const target = '@bleedingdev/modern-js-app-tools';
    const renderer = f.framework(
      target,
      {
        [R]: routerVersion,
      },
      request === 'catalog:ultramodern'
        ? { exports: { '.': { import: './entry.cjs' } } }
        : {},
    );
    assert(f.rootManifest.dependencies);
    delete f.rootManifest.dependencies[target];
    assert(request !== undefined);
    f.rootManifest.dependencies['@modern-js/app-tools'] = request;
    fs.mkdirSync(path.join(f.root, 'node_modules/@modern-js'), {
      recursive: true,
    });
    fs.symlinkSync(
      renderer,
      path.join(f.root, 'node_modules/@modern-js/app-tools'),
    );
    const workspaceFile = path.join(f.root, 'pnpm-workspace.yaml');
    const indent = request === 'catalog:' ? '  ' : '    ';
    fs.writeFileSync(
      workspaceFile,
      `${catalog}:\n${indent}'@modern-js/app-tools': npm:${target}@1.0.0\n`,
    );
    f.save();
    const receipt = await verifySupportConsumer(f);
    assert(receipt.owners.some(owner => owner.directory === renderer));
    fs.writeFileSync(
      workspaceFile,
      `${catalog}:\n${indent}'@modern-js/app-tools': npm:@unreviewed/other@1.0.0\n`,
    );
    await assert.rejects(verifySupportConsumer(f), /Wrong owning manifest/);
    fs.writeFileSync(workspaceFile, `${catalog}: {}\n`);
    await assert.rejects(
      verifySupportConsumer(f),
      /catalog .* omits @modern-js\/app-tools/u,
    );
  });
}
test('catalog resolution cannot replace exact direct support authority', async () => {
  const f = fixture();
  f.rootManifest.devDependencies[R] = 'catalog:';
  f.save();
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    `catalog:\n  '${R}': ${required(f.descriptor.packages[R]).request}\n`,
  );
  await assert.rejects(
    verifySupportConsumer(f),
    /differs from support request/,
  );
});
test('workspace catalog changes during transport invalidate the receipt', async () => {
  const f = fixture();
  const target = '@synthetic/renderer';
  f.framework(target, { [R]: routerVersion });
  assert(f.rootManifest.dependencies);
  f.rootManifest.dependencies[target] = 'catalog:';
  f.save();
  const workspaceFile = path.join(f.root, 'pnpm-workspace.yaml');
  fs.writeFileSync(workspaceFile, `catalog:\n  '${target}': 1.0.0\n`);
  const transport = f.fetchArtifact;
  f.fetchArtifact = async (...args) => {
    fs.appendFileSync(workspaceFile, '# changed after resolution\n');
    return transport(...args);
  };
  await assert.rejects(verifySupportConsumer(f), /workspace catalog changed/);
});
test('pnpm-like symlinks resolve to one physical support tree from real owner locations', async () => {
  const f = fixture();
  const linked = path.join(f.root, 'node_modules', R);
  const physical = path.join(f.root, '.store/arbitrary-name/node_modules', R);
  fs.mkdirSync(path.dirname(physical), { recursive: true });
  fs.renameSync(linked, physical);
  fs.symlinkSync(physical, linked);
  const renderer = f.framework('@synthetic/renderer', {
    [R]: routerVersion,
  });
  const realRenderer = path.join(
    f.root,
    '.store/other-arbitrary-name/node_modules/@synthetic/renderer',
  );
  fs.mkdirSync(path.dirname(realRenderer), { recursive: true });
  fs.renameSync(renderer, realRenderer);
  fs.symlinkSync(realRenderer, renderer);
  const peerLink = path.join(
    f.root,
    '.store/other-arbitrary-name/node_modules',
    R,
  );
  fs.mkdirSync(path.dirname(peerLink), { recursive: true });
  fs.symlinkSync(physical, peerLink);
  const receipt = await verifySupportConsumer(f);
  assert(receipt.packages[0]);
  assert.equal(receipt.packages[0].directory, physical);
  assert(
    receipt.resolutions.some(
      item => item.owner === realRenderer && item.directory === physical,
    ),
  );
});
test('workspace root must host the generator dependency on the required TanStack adapter', async () => {
  // Minimal installed projection: a root without TanStack routing selects these
  // two support inputs, but create also requires plugin-tanstack by npm alias.
  // Adapter availability is not the same thing as the selected app router.
  const selected = ['@effect/opentelemetry', 'rsbuild-plugin-dts'];
  const f = fixture(selected);
  const generatorName = '@bleedingdev/modern-js-ultramodern-create';
  const rendererName = '@bleedingdev/modern-js-plugin-tanstack';
  const generator = f.framework(
    generatorName,
    {},
    {
      ultramodern: {
        sourceName: '@modern-js/ultramodern-create',
        supportArtifacts: f.descriptor,
      },
      dependencies: {
        '@modern-js/plugin-tanstack': `npm:${rendererName}@1.0.0`,
      },
    },
  );
  const renderer = f.framework(
    rendererName,
    { [R]: routerVersion },
    {
      ultramodern: {
        sourceName: '@modern-js/plugin-tanstack',
        supportArtifacts: f.descriptor,
      },
    },
  );
  assert(f.rootManifest.dependencies);
  delete f.rootManifest.dependencies[rendererName];
  fs.mkdirSync(path.join(generator, 'node_modules/@modern-js'), {
    recursive: true,
  });
  fs.symlinkSync(
    renderer,
    path.join(generator, 'node_modules/@modern-js/plugin-tanstack'),
  );
  f.save();
  await assert.rejects(
    verifySupportConsumer(f),
    /@tanstack\/react-router: owner closure requires a selected direct host/,
  );

  // The owner contract stays required; generation must provide its exact host.
  f.rootManifest.devDependencies[R] = required(
    f.descriptor.packages[R],
  ).request;
  f.save();
  unpack(
    fileBytes(f.payloads, p.assetFilename(R, routerVersion)),
    path.join(f.root, 'node_modules', R),
  );
  const receipt = await verifySupportConsumer(f);
  assert.deepEqual(receipt.selectedPackages, [...selected, R].sort());
  assert(
    receipt.resolutions.some(
      item => item.owner === renderer && item.name === R,
    ),
  );
});
test('private support aliases and orphan peer metadata reject', async () => {
  const f = fixture();
  f.rootManifest.dependencies = {
    'private-router': `npm:${R}@${routerVersion}`,
  };
  fs.symlinkSync(
    path.join(f.root, 'node_modules', R),
    path.join(f.root, 'node_modules/private-router'),
  );
  f.save();
  await assert.rejects(
    verifySupportConsumer(f),
    /private support correction alias/,
  );
  const g = fixture();
  g.framework(
    '@synthetic/bff',
    {},
    { peerDependenciesMeta: { '@effect/opentelemetry': { optional: true } } },
  );
  await assert.rejects(verifySupportConsumer(g), /wrong framework peer/);
});
test('actual owner manifest changes during transport invalidate the receipt', async () => {
  const f = fixture();
  const owner = f.framework('@synthetic/renderer', {
    [R]: routerVersion,
  });
  const transport = f.fetchArtifact;
  f.fetchArtifact = async (url, options) => {
    const response = await transport(url, options);
    if (url === f.descriptor.manifest.request)
      fs.appendFileSync(path.join(owner, 'package.json'), ' ');
    return response;
  };
  await assert.rejects(verifySupportConsumer(f), /owner manifest changed/);
});
test('the default GitHub reader rejects a successful run from a different source', async () => {
  const f = fixture();
  const { readGithub, fetchArtifact, ...optionsWithoutReader } = f;
  let source = producer.source;
  /** @type {typeof fetch} */
  const githubFetch = async (url, options) => {
    assert(typeof url === 'string');
    if (!url.startsWith('https://api.github.com/'))
      return fetchArtifact(url, options);
    const route = url.slice('https://api.github.com'.length);
    const evidence = await readGithub(route);
    if (route.endsWith('/attempts/2')) {
      assert(evidence && 'head_sha' in evidence);
      evidence.head_sha = source;
    }
    return Response.json(evidence);
  };
  const options = { ...optionsWithoutReader, fetchArtifact: githubFetch };
  await verifySupportConsumer(options);
  source = 'b'.repeat(40);
  await assert.rejects(verifySupportConsumer(options));
});

test('authenticated different gzip encoding accepts identical canonical tar and installed bytes', async () => {
  const f = fixture();
  const filename = p.assetFilename(R, routerVersion);
  const original = fileBytes(f.payloads, filename);
  const bytes = gzipSync(gunzipSync(original), { level: 1 });
  assert(!bytes.equals(original));
  f.payloads.set(filename, bytes);
  assert(R in f.manifest.packages);
  const runtimePackage = f.manifest.packages[R];
  assert(
    runtimePackage !== null &&
      typeof runtimePackage === 'object' &&
      'integrity' in runtimePackage,
  );
  runtimePackage.integrity = p.integrity(bytes);
  f.seal();
  f.rootManifest.ultramodern.supportArtifacts = f.descriptor;
  f.save();
  const receipt = await verifySupportConsumer(f);
  assert(receipt.packages[0]);
  assert.equal(receipt.packages[0].integrity, p.integrity(bytes));
});
/**
 * @param {ReturnType<typeof fixture>} f
 * @param {{name:string, version:string} & Record<string,unknown>} manifest
 * @param {ReturnType<typeof inspectNpmTarball>} [packed]
 */
function upstreamOwner(f, manifest, packed) {
  const directory = path.join(f.root, 'node_modules', manifest.name);
  if (packed !== undefined) {
    for (const file of packed.files) {
      const filename = path.join(directory, file.path);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, fileBytes(packed.fileContents, file.path), {
        mode: file.mode & 0o777,
      });
    }
  } else {
    writeManifest(directory, manifest);
    fs.writeFileSync(
      path.join(directory, 'entry.cjs'),
      'throw new Error("UPSTREAM EXECUTED");',
    );
  }
  f.rootManifest.dependencies ??= {};
  f.rootManifest.dependencies[manifest.name] = manifest.version;
  f.save();
  return directory;
}
/** @param {ReturnType<typeof fixture>} f @param {string} name */
function stubOrdinaryDependency(f, name) {
  upstreamOwner(f, { name, version: '1.0.0', main: './entry.cjs' });
}
function peerAliasFixture() {
  const f = fixture();
  const name = '@module-federation/runtime-tools';
  const target = '@bleedingdev/mf-runtime-tools';
  const runtime = path.join(f.root, 'node_modules', name);
  writeManifest(runtime, {
    name: target,
    version: '2.9.5',
    main: './entry.cjs',
  });
  fs.writeFileSync(path.join(runtime, 'entry.cjs'), 'throw Error("EXECUTED")');
  const core = upstreamOwner(f, {
    name: '@rspack/core',
    version: '2.3.2',
    main: './entry.cjs',
    peerDependencies: { [name]: '^0.24.1 || ^2.0.0' },
  });
  const provider = upstreamOwner(f, {
    name: '@bleedingdev/mf-rspack',
    version: '2.9.5',
    main: './entry.cjs',
    dependencies: { [name]: `npm:${target}@2.9.5` },
    peerDependencies: { '@rspack/core': '^2.0.0' },
  });
  return { f, name, target, runtime, core, provider };
}
test('installer boundary: a nested importer uses its explicit workspace installation context for inherited peers', async () => {
  const { f, provider } = peerAliasFixture();
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    'packages:\n  - apps/*\n',
  );
  const app = path.join(f.root, 'apps/app');
  const manifest = {
    ...structuredClone(f.rootManifest),
    name: '@synthetic/app',
    dependencies: { '@rspack/core': '^2.0.0' },
  };
  writeManifest(app, manifest);
  const options = { ...f, root: app };
  await assert.rejects(
    verifySupportConsumer(options),
    /no installed peer provider alias authority/,
  );
  await verifySupportConsumer({ ...options, workspaceRoot: f.root });
  const providerManifest = JSON.parse(
    fs.readFileSync(path.join(provider, 'package.json'), 'utf8'),
  );
  providerManifest.ultramodern = { supportArtifacts: { wrong: true } };
  writeManifest(provider, providerManifest);
  await assert.rejects(
    verifySupportConsumer({ ...options, workspaceRoot: f.root }),
    /exact support descriptor/,
  );
});
test('installer boundary: ordinary alias copies may differ physically, but not in provider identity or version', async () => {
  const { f, name, target, provider } = peerAliasFixture();
  const copy = path.join(provider, 'node_modules', name);
  writeManifest(copy, { name: target, version: '2.9.5', main: './entry.cjs' });
  fs.writeFileSync(path.join(copy, 'entry.cjs'), 'throw Error("EXECUTED")');
  await verifySupportConsumer(f);
  writeManifest(copy, { name: target, version: '2.9.4', main: './entry.cjs' });
  await assert.rejects(verifySupportConsumer(f), /installed alias version/);
});
test('installer boundary: renamed peer without a related declared provider is never normalized', async () => {
  for (const kind of ['absent', 'unrelated', 'plain', 'wrong-target']) {
    const { f, name, provider } = peerAliasFixture();
    const manifest = JSON.parse(
      fs.readFileSync(path.join(provider, 'package.json'), 'utf8'),
    );
    if (kind === 'absent') {
      assert(f.rootManifest.dependencies);
      delete f.rootManifest.dependencies[manifest.name];
      f.save();
    } else {
      if (kind === 'unrelated') delete manifest.peerDependencies;
      if (kind === 'plain') manifest.dependencies[name] = '^2.0.0';
      if (kind === 'wrong-target')
        manifest.dependencies[name] = 'npm:@unproven/runtime-tools@2.9.5';
      writeManifest(provider, manifest);
    }
    await assert.rejects(verifySupportConsumer(f), /Wrong owning manifest/);
  }
});
test('installer boundary: alias proofs retain entry containment and provider mutation checks', async () => {
  const escaping = peerAliasFixture();
  writeManifest(escaping.runtime, {
    name: escaping.target,
    version: '2.9.5',
    main: '../foreign.cjs',
  });
  fs.writeFileSync(
    path.join(escaping.runtime, '../foreign.cjs'),
    'throw Error("EXECUTED")',
  );
  await assert.rejects(
    verifySupportConsumer(escaping.f),
    /escapes owning package/,
  );
  const { f, provider } = peerAliasFixture();
  const transport = f.fetchArtifact;
  f.fetchArtifact = async (...args) => {
    fs.appendFileSync(path.join(provider, 'package.json'), '\n');
    return transport(...args);
  };
  await assert.rejects(verifySupportConsumer(f), /owner manifest changed/);
});
test('installer boundary: range-scoped workspace override proves a renamed runtime dependency', async () => {
  const f = fixture();
  upstreamOwner(f, {
    name: 'micromatch',
    version: '4.0.8',
    main: './entry.cjs',
    dependencies: { braces: '^3.0.3' },
  });
  const braces = path.join(f.root, 'node_modules/braces');
  writeManifest(braces, {
    name: '@bleedingdev/braces',
    version: '3.0.4',
    main: './entry.cjs',
  });
  fs.writeFileSync(path.join(braces, 'entry.cjs'), 'throw Error("EXECUTED")');
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    "overrides:\n  'braces@>=3.0.0 <3.0.4': npm:@bleedingdev/braces@3.0.4\n",
  );
  await verifySupportConsumer(f);
  const workspace = path.join(f.root, 'pnpm-workspace.yaml');
  for (const selector of [
    'braces@^2.0.0',
    'other-parent>braces@^3.0.3',
    'micromatch@^5.0.0>braces',
  ]) {
    fs.writeFileSync(
      workspace,
      `overrides:\n  '${selector}': npm:@bleedingdev/braces@3.0.4\n`,
    );
    await assert.rejects(verifySupportConsumer(f), /Wrong owning manifest/);
  }
  fs.writeFileSync(
    workspace,
    "overrides:\n  'micromatch@^4.0.0>braces@>=3.0.0 <3.0.4': npm:@bleedingdev/braces@3.0.4\n",
  );
  await verifySupportConsumer(f);
  writeManifest(braces, {
    name: '@unproven/braces',
    version: '3.0.4',
    main: './entry.cjs',
  });
  await assert.rejects(verifySupportConsumer(f), /Wrong owning manifest/);
  writeManifest(braces, {
    name: '@bleedingdev/braces',
    version: '3.0.5',
    main: './entry.cjs',
  });
  await assert.rejects(verifySupportConsumer(f), /installed alias version/);
});
test('installer boundary: actual workspace siblings have exact root-direct authority, not published peers', async () => {
  const { verifySupportWorkspace } = await import(
    '../verify-support-workspace.mjs'
  );
  const f = fixture();
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    'packages:\n  - apps/*\n',
  );
  const sibling = path.join(f.root, 'apps/sibling');
  writeManifest(sibling, {
    name: '@synthetic/sibling',
    version: '1.0.0',
    main: './entry.cjs',
    ultramodern: { supportArtifacts: f.descriptor },
    dependencies: { [R]: required(f.descriptor.packages[R]).request },
  });
  fs.writeFileSync(path.join(sibling, 'entry.cjs'), 'throw Error("EXECUTED")');
  fs.mkdirSync(path.join(f.root, 'node_modules/@synthetic'), {
    recursive: true,
  });
  fs.symlinkSync(sibling, path.join(f.root, 'node_modules/@synthetic/sibling'));
  f.rootManifest.dependencies = { '@synthetic/sibling': 'workspace:*' };
  f.save();
  const receipt = await verifySupportWorkspace(f);
  assert.deepEqual(
    receipt.importers.map(importer => importer.root),
    [fs.realpathSync(f.root), fs.realpathSync(sibling)],
  );
  assert(receipt.importers[0]);
  assert(
    receipt.importers[0].owners.some(
      owner => owner.directory === sibling && owner.role === 'root-direct',
    ),
  );
  // The same installed package is not a consumer without explicit membership.
  await assert.rejects(
    verifySupportConsumer(f),
    /framework owner must use a peer/,
  );
  const siblingManifest = JSON.parse(
    fs.readFileSync(path.join(sibling, 'package.json'), 'utf8'),
  );
  siblingManifest.dependencies[R] = routerVersion;
  writeManifest(sibling, siblingManifest);
  await assert.rejects(
    verifySupportWorkspace(f),
    /differs from support request/,
  );
  siblingManifest.dependencies[R] = required(f.descriptor.packages[R]).request;
  writeManifest(sibling, siblingManifest);
  unpack(
    fileBytes(f.payloads, p.assetFilename(R, routerVersion)),
    path.join(sibling, 'node_modules', R),
  );
  await assert.rejects(verifySupportWorkspace(f), /wrong physical peer/);
});
test('installer boundary: workspace discovery excludes installed descriptors and rejects escaped symlink members', async () => {
  const { supportWorkspaceImporters, verifySupportWorkspace } = await import(
    '../verify-support-workspace.mjs'
  );
  const f = fixture();
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    'packages:\n  - "**"\n',
  );
  upstreamOwner(f, {
    name: 'foreign-descriptor',
    version: '1.0.0',
    main: './entry.cjs',
    ultramodern: { supportArtifacts: f.descriptor },
    dependencies: { [R]: required(f.descriptor.packages[R]).request },
  });
  assert.deepEqual(supportWorkspaceImporters(f.root), [f.root]);
  await assert.rejects(
    verifySupportWorkspace(f),
    /framework owner must use a peer/,
  );
  const outside = fs.mkdtempSync(path.join(directory, 'outside-member-'));
  writeManifest(outside, { name: 'outside', version: '1.0.0' });
  fs.mkdirSync(path.join(f.root, 'apps'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.root, 'apps/outside'));
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    'packages:\n  - apps/outside\n',
  );
  assert.throws(
    () => supportWorkspaceImporters(f.root),
    /escapes consumer boundary/,
  );
});
test('installer boundary: support overrides cannot replace exact authority or published framework peers', async () => {
  const f = fixture();
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    `packages:\n  - packages/*\noverrides:\n  '${R}': npm:@unproven/react-router@${routerVersion}\n`,
  );
  f.framework('@modern-js/plugin-tanstack', { [R]: '^1.170.46' });
  await assert.rejects(verifySupportConsumer(f), /wrong framework peer/);
  delete f.rootManifest.dependencies;
  f.rootManifest.devDependencies[R] = routerVersion;
  f.save();
  await assert.rejects(
    verifySupportConsumer(f),
    /differs from support request/,
  );
});
test('actual webpack resolves its declared npm events package despite Node builtin precedence', async () => {
  const f = fixture();
  const webpack = actualUpstream.get('webpack');
  const events = actualUpstream.get('events');
  upstreamOwner(f, webpack.packageJson, webpack);
  for (const name of Object.keys(webpack.packageJson.dependencies))
    if (name !== 'events') stubOrdinaryDependency(f, name);
  const installed = upstreamOwner(f, events.packageJson, events);
  assert(f.rootManifest.dependencies);
  delete f.rootManifest.dependencies[events.packageJson.name];
  f.save();
  await verifySupportConsumer(f);
  fs.rmSync(installed, { recursive: true, force: true });
  await assert.rejects(
    verifySupportConsumer(f),
    /events: required installed dependency is missing/u,
  );
});
test('builtin-named npm packages retain their physical dependency and peer closure', async () => {
  const name = 'buffer';
  const f = fixture();
  upstreamOwner(f, {
    name: 'upstream-browser-bundler',
    version: '1.0.0',
    main: './entry.cjs',
    dependencies: { [name]: '1.0.0' },
  });
  const owner = upstreamOwner(f, {
    name,
    version: '1.0.0',
    main: './entry.cjs',
    peerDependencies: { [R]: '^1.170.46' },
  });
  assert(f.rootManifest.dependencies);
  delete f.rootManifest.dependencies[name];
  f.save();
  const receipt = await verifySupportConsumer(f);
  assert(
    receipt.resolutions.some(item => item.owner === owner && item.name === R),
    `${name}: the installed npm peer must be inspected, not the Node builtin`,
  );
  writeManifest(owner, {
    name,
    version: '1.0.0',
    main: './entry.cjs',
    dependencies: { 'absent-npm-dependency': '1.0.0' },
  });
  await assert.rejects(
    verifySupportConsumer(f),
    /absent-npm-dependency: required installed dependency is missing/u,
  );
});
test('actual terser nested dist manifest does not become an installed owner', async () => {
  const f = fixture();
  const packed = actualUpstream.get('terser');
  upstreamOwner(f, packed.packageJson, packed);
  for (const name of Object.keys(packed.packageJson.dependencies))
    stubOrdinaryDependency(f, name);
  await verifySupportConsumer(f);
});
test('nested named private package scopes do not replace the installed package owner', async () => {
  const f = fixture();
  const owner = upstreamOwner(f, {
    name: 'minifier-with-dist-scope',
    version: '1.0.0',
    main: './dist/bundle.min.js',
    peerDependencies: { [R]: '^1.170.46' },
  });
  writeManifest(path.join(owner, 'dist'), {
    name: 'dist',
    private: true,
    type: 'commonjs',
    // A nested scope is not a separately installed runtime owner.
    dependencies: { 'not-an-installed-dependency': '1.0.0' },
  });
  fs.writeFileSync(
    path.join(owner, 'dist/bundle.min.js'),
    'throw new Error("NESTED RUNTIME EXECUTED");',
  );
  const receipt = await verifySupportConsumer(f);
  assert(
    receipt.resolutions.some(item => item.owner === owner && item.name === R),
  );
});
test('public entries outside the resolved physical package remain rejected', async () => {
  const f = fixture();
  const owner = upstreamOwner(f, {
    name: 'escaping-package',
    version: '1.0.0',
    main: '../foreign-entry.cjs',
  });
  fs.writeFileSync(
    path.join(owner, '../foreign-entry.cjs'),
    'throw new Error("FOREIGN RUNTIME EXECUTED");',
  );
  await assert.rejects(
    verifySupportConsumer(f),
    /Resolved entry escapes owning package/u,
  );
});
test('actual upstream @tanstack/react-router-ssr-query manifest: admitting router range and foreign dev edge require no fork descriptor', async () => {
  const f = fixture();
  const packed = actualUpstream.get('@tanstack/react-router-ssr-query');
  const owner = upstreamOwner(f, packed.packageJson, packed);
  // React and Query peers are ordinary installed hosts, not support inputs.
  for (const name of [
    ...Object.keys(packed.packageJson.dependencies),
    ...Object.keys(packed.packageJson.peerDependencies).filter(
      name => name !== R,
    ),
  ])
    stubOrdinaryDependency(f, name);
  const receipt = await verifySupportConsumer(f);
  assert(
    receipt.resolutions.some(item => item.owner === owner && item.name === R),
  );
});
test('actual upstream @rstest/adapter-rsbuild manifest: admitting rstest range needs no fork descriptor', async () => {
  const f = fixture(['@rstest/core']);
  const packed = actualUpstream.get('@rstest/adapter-rsbuild');
  const owner = upstreamOwner(f, packed.packageJson, packed);
  stubOrdinaryDependency(f, '@rsbuild/core');
  const receipt = await verifySupportConsumer(f);
  assert(
    receipt.resolutions.some(
      item => item.owner === owner && item.name === '@rstest/core',
    ),
  );
});
test('upstream native peer ranges require the exact installed registry identity', async () => {
  const name = '@rstest/core';
  for (const [installed, version] of [
    [name, '1.0.0'],
    [name, '1.0.1'],
    ['alias', '1.0.0'],
  ]) {
    const f = fixture();
    stubOrdinaryDependency(f, name);
    const owner = upstreamOwner(f, {
      name: 'upstream-native-adapter',
      version: '1.0.0',
      main: './entry.cjs',
      peerDependencies: { [name]: '^1.0.0' },
    });
    if (installed === name && version === '1.0.0') {
      assert.deepEqual((await verifySupportConsumer(f)).selectedPackages, [R]);
      continue;
    }
    const nested = path.join(owner, 'node_modules', name);
    writeManifest(nested, { name: installed, version, main: './entry.cjs' });
    fs.writeFileSync(path.join(nested, 'entry.cjs'), 'throw Error("EXECUTED")');
    await assert.rejects(
      verifySupportConsumer(f),
      /private support correction alias|Wrong owning manifest/,
    );
  }
});

test('ordinary upstream dev-only support tooling is irrelevant when unselected or selected', async () => {
  for (const selected of [[R], [R, '@rstest/core']]) {
    const f = fixture(selected);
    upstreamOwner(f, {
      name: 'upstream-test-tool-user',
      version: '1.0.0',
      main: './entry.cjs',
      devDependencies: { '@rstest/core': '^0.1.0' },
    });
    await verifySupportConsumer(f);
  }
});
test('ordinary upstream optional disabled support integration does not select OTel', async () => {
  const f = fixture();
  upstreamOwner(f, {
    name: 'upstream-optional-integration',
    version: '1.0.0',
    main: './entry.cjs',
    peerDependencies: { '@effect/opentelemetry': '^4.1.0' },
    peerDependenciesMeta: { '@effect/opentelemetry': { optional: true } },
  });
  assert.deepEqual((await verifySupportConsumer(f)).selectedPackages, [R]);
});

test('upstream ranges cannot conceal incompatible peers, required closure, or private copies', async () => {
  const wrongRange = fixture();
  upstreamOwner(wrongRange, {
    name: 'upstream-wrong-range',
    version: '1.0.0',
    main: './entry.cjs',
    peerDependencies: { [R]: '^2.0.0' },
  });
  await assert.rejects(
    verifySupportConsumer(wrongRange),
    /range does not admit/,
  );
  const missingHost = fixture();
  upstreamOwner(missingHost, {
    name: 'upstream-required-otel',
    version: '1.0.0',
    main: './entry.cjs',
    peerDependencies: { '@effect/opentelemetry': '^4.1.0' },
  });
  await assert.rejects(
    verifySupportConsumer(missingHost),
    /requires a selected direct host/,
  );
  for (const block of ['dependencies', 'peerDependencies']) {
    const duplicate = fixture();
    const owner = upstreamOwner(duplicate, {
      name: 'upstream-private-copy',
      version: '1.0.0',
      main: './entry.cjs',
      [block]: { [R]: '^1.170.46' },
    });
    const receipt = await verifySupportConsumer(duplicate);
    assert(
      receipt.resolutions.some(item => item.owner === owner && item.name === R),
    );
    unpack(
      fileBytes(duplicate.payloads, p.assetFilename(R, routerVersion)),
      path.join(owner, 'node_modules', R),
    );
    await assert.rejects(
      verifySupportConsumer(duplicate),
      /wrong physical peer/,
    );
  }
});
test('foreign descriptor presence commits even without edges or on dev-only tooling', async () => {
  for (const devDependencies of [undefined, { '@rstest/core': '^0.1.0' }]) {
    const f = fixture();
    upstreamOwner(f, {
      name: 'ordinary-descriptor-claim',
      version: '1.0.0',
      main: './entry.cjs',
      ultramodern: { supportArtifacts: { protocol: 'wrong' } },
      ...(devDependencies !== undefined ? { devDependencies } : {}),
    });
    await assert.rejects(verifySupportConsumer(f), /exact support descriptor/);
  }
});
test('actual source name and sourceName metadata keep exact fork authority, including dev-only owners', async () => {
  for (const identity of [
    { name: '@modern-js/plugin-tanstack' },
    {
      name: '@bleedingdev/modern-js-plugin-tanstack',
      ultramodern: { sourceName: '@modern-js/plugin-tanstack' },
    },
  ]) {
    const missing = fixture();
    upstreamOwner(missing, {
      ...identity,
      version: '1.0.0',
      main: './entry.cjs',
      peerDependencies: { [R]: '^1.170.46' },
    });
    await assert.rejects(
      verifySupportConsumer(missing),
      /exact support descriptor/,
    );
    const ranged = fixture();
    upstreamOwner(ranged, {
      ...identity,
      version: '1.0.0',
      main: './entry.cjs',
      ultramodern: {
        ...identity.ultramodern,
        supportArtifacts: ranged.descriptor,
      },
      peerDependencies: { [R]: '^1.170.46' },
    });
    await assert.rejects(verifySupportConsumer(ranged), /wrong framework peer/);
  }
  const dev = fixture();
  upstreamOwner(dev, {
    name: '@modern-js/test-owner',
    version: '1.0.0',
    main: './entry.cjs',
    devDependencies: { '@rstest/core': '^0.12.0' },
  });
  await assert.rejects(verifySupportConsumer(dev), /exact support descriptor/);
});

test('workspace pipeline verifies every selected real importer and rejects a second registry request', async () => {
  const { verifySupportWorkspace } = await import(
    '../verify-support-workspace.mjs'
  );
  const f = fixture([R]);
  fs.writeFileSync(
    path.join(f.root, 'pnpm-workspace.yaml'),
    'packages:\n  - apps/*\n  - "!apps/excluded"\n',
  );
  const app = path.join(f.root, 'apps/app');
  writeManifest(app, {
    ...structuredClone(f.rootManifest),
    name: '@synthetic/app',
  });
  fs.symlinkSync(
    path.join(f.root, 'node_modules'),
    path.join(app, 'node_modules'),
    'dir',
  );
  writeManifest(path.join(f.root, 'apps/excluded'), {
    name: '@synthetic/excluded',
    dependencies: { [R]: 'bad' },
  });
  const receipt = await verifySupportWorkspace(f);
  assert.deepEqual(
    receipt.importers.map(item => item.root).sort(),
    [f.root, app].sort(),
  );
  writeManifest(app, {
    ...structuredClone(f.rootManifest),
    name: '@synthetic/app',
    devDependencies: { [R]: routerVersion },
  });
  await assert.rejects(
    verifySupportWorkspace(f),
    /differs from support request/,
  );
});

test('selected importer fetches only its payload and upstream, never unrelated support payloads', async () => {
  const f = fixture([R]);
  f.framework(
    '@synthetic/dev-tools',
    {},
    { devDependencies: { '@rstest/core': required(p.cohort['@rstest/core']) } },
  );
  /** @type {string[]} */
  const requests = [];
  /** @type {typeof fetch} */
  const fetchArtifact = async (input, init) => {
    assert(typeof input === 'string');
    requests.push(input);
    return f.fetchArtifact(input, init);
  };
  const receipt = await verifySupportConsumer({ ...f, fetchArtifact });
  assert.deepEqual(receipt.selectedPackages, [R]);
  for (const name of Object.keys(p.cohort).filter(name => name !== R)) {
    assert(!requests.includes(required(f.descriptor.packages[name]).request));
    const input = inputs[name];
    assert(input !== undefined, `Missing support input: ${name}`);
    assert(!requests.includes(input.upstream.request));
  }
});

test('source and packed admission enforce descriptors, exact peers and artifact integrity', async () => {
  const { assertReleaseSupportOwners, verifyReleaseSupportOwners } =
    await import('../lib/support-release-admission.mjs');
  const f = fixture([R]);
  const sourceManifest = {
    name: '@modern-js/plugin-tanstack',
    version: '1.0.0',
    publishConfig: { access: 'public' },
    peerDependencies: { [R]: routerVersion },
  };
  assert.throws(
    () => assertReleaseSupportOwners([sourceManifest]),
    /descriptor required/,
  );
  const manifest = {
    ...sourceManifest,
    ultramodern: { supportArtifacts: f.descriptor },
  };
  assert.deepEqual(assertReleaseSupportOwners([manifest]), f.descriptor);
  const bytes = packFiles(
    new Map([
      [
        'package.json',
        { bytes: Buffer.from(JSON.stringify(manifest)), mode: 0o644 },
      ],
    ]),
  );
  assert.deepEqual(
    await verifyReleaseSupportOwners([{ bytes }], f),
    f.descriptor,
  );
  // The production call receives verified release records with artifactPath,
  // not an in-memory bytes field. Re-read and authenticate that exact file.
  const { createHash } = await import('node:crypto');
  const inspected = inspectNpmTarball(bytes);
  const artifactPath = path.join(
    f.root,
    'tarballs',
    'actual-release-owner.tgz',
  );
  fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
  fs.writeFileSync(artifactPath, bytes);
  const item = {
    artifactPath,
    tarballPath: path.relative(f.root, artifactPath),
    targetName: manifest.name,
    sourceName: manifest.name,
    version: '1.0.0',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    shasum: createHash('sha1').update(bytes).digest('hex'),
    integrity: p.integrity(bytes),
    fileCount: inspected.fileCount,
    unpackedSize: inspected.unpackedSize,
    packageJsonSha256: inspected.packageJsonSha256,
    fileListSha256: inspected.fileListSha256,
  };
  assert.deepEqual(await verifyReleaseSupportOwners([item], f), f.descriptor);
  fs.appendFileSync(artifactPath, 'tampered');
  await assert.rejects(verifyReleaseSupportOwners([item], f), /size mismatch/);
  const wrong = structuredClone(manifest);
  wrong.peerDependencies[R] = '^1.170.46';
  await assert.rejects(
    verifyReleaseSupportOwners(
      [
        {
          bytes: packFiles(
            new Map([
              [
                'package.json',
                { bytes: Buffer.from(JSON.stringify(wrong)), mode: 0o644 },
              ],
            ]),
          ),
        },
      ],
      f,
    ),
    /wrong framework peer/,
  );
});
