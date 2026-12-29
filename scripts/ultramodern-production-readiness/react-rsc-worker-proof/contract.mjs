import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import {
  confinedPath,
  fileEvidence,
  sha256,
} from '../../lib/file-evidence.mjs';
import {
  inspectNpmTarball,
  readVerifiedPackageArtifactBytes,
  verifySidecarArtifacts,
} from '../../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { validateDescriptor as validateNative } from '../../ultramodern-renderers/native-artifacts/protocol.mjs';
import { supportProtocol } from '../../ultramodern-support-artifacts/admitted-cohort.mjs';

export { confinedPath, fileEvidence, sha256 };

/** @param {string} directory
 * @returns {string[]} */
export function ordinaryFiles(directory) {
  assert(
    !fs.lstatSync(directory).isSymbolicLink(),
    `Unexpected proof input symlink: ${directory}`,
  );
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap(entry => {
      const file = path.join(directory, entry.name);
      assert(
        !entry.isSymbolicLink(),
        `Unexpected proof input symlink: ${file}`,
      );
      return entry.isDirectory() ? ordinaryFiles(file) : [file];
    })
    .sort();
}

/** @param {readonly string[]} argv */
export function parseArgs(argv) {
  const required = [
    '--manifest',
    '--expected-source-revision',
    '--expected-version',
    '--work-dir',
    '--receipt',
    '--store-dir',
    '--browser-executable',
    '--owner',
    '--owner-pid',
  ];
  /** @type {Map<string,string>} */
  const values = new Map();
  const optional = ['--continue-from', '--prior-receipt'];
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    assert(
      key !== undefined && (required.includes(key) || optional.includes(key)),
      `Unknown argument: ${key}`,
    );
    assert(!values.has(key), `Duplicate argument: ${key}`);
    assert(
      typeof value === 'string' && value.length > 0 && !value.startsWith('--'),
      `${key} requires a value`,
    );
    values.set(key, value);
  }
  /** @param {string} key */
  const requiredValue = key => {
    const value = values.get(key);
    assert(value !== undefined, `${key} is required`);
    return value;
  };
  for (const key of required) requiredValue(key);
  /** @param {string} key */
  const absolute = key => {
    assert(path.isAbsolute(requiredValue(key)), `${key} must be absolute`);
    return path.resolve(requiredValue(key));
  };
  assert(
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(
      requiredValue('--expected-source-revision'),
    ),
  );
  assert(/^[1-9]\d*$/u.test(requiredValue('--owner-pid')));
  const workDir = absolute('--work-dir');
  const receipt = absolute('--receipt');
  confinedPath(workDir, path.relative(workDir, receipt));
  const continueFrom = values.get('--continue-from');
  assert(
    continueFrom === undefined || continueFrom === 'materialized-fixture',
    'Only the materialized-fixture continuation cursor is supported',
  );
  assert.equal(
    Boolean(continueFrom),
    values.has('--prior-receipt'),
    '--continue-from materialized-fixture requires --prior-receipt, and vice versa',
  );
  return {
    manifestPath: absolute('--manifest'),
    expectedSourceRevision: requiredValue('--expected-source-revision'),
    expectedVersion: requiredValue('--expected-version'),
    workDir,
    receipt,
    storeDir: absolute('--store-dir'),
    browserExecutable: absolute('--browser-executable'),
    owner: requiredValue('--owner'),
    ownerPid: Number(requiredValue('--owner-pid')),
    ...(continueFrom !== undefined
      ? {
          continueFrom,
          priorReceipt: absolute('--prior-receipt'),
        }
      : {}),
  };
}

/**
 * @typedef {ReturnType<typeof import('../../ultramodern-publish/lib/source-create-proof/release-manifest.mjs').readReleaseManifest>} Release
 * @param {{fixtureRoot:string, consumer:string, release?:{source:{commit:string},release:{version:string},manifestSha256:string,cohortDigest:string}, priorReceipt?:string|undefined}} options
 */
export function materializeFixtureSources({
  fixtureRoot,
  consumer,
  release,
  priorReceipt,
}) {
  const fixture = ordinaryFiles(fixtureRoot).map(file =>
    fileEvidence(file, fixtureRoot),
  );
  let sourceRoot = fixtureRoot;
  let reusedFixture;
  if (priorReceipt !== undefined) {
    assert(release !== undefined);
    const priorRoot = path.dirname(priorReceipt);
    const receiptEvidence = fileEvidence(priorReceipt, priorRoot);
    const bytes = fs.readFileSync(priorReceipt);
    assert.equal(sha256(bytes), receiptEvidence.sha256);
    const previous = JSON.parse(bytes.toString('utf8'));
    assert.equal(
      previous.schema,
      'bleedingdev.ultramodern.react-rsc-workerd-proof',
    );
    assert.equal(previous.schemaVersion, 1);
    assert.equal(
      previous.status,
      'failed',
      'Only a failed materialized fixture can be continued',
    );
    assert.deepEqual(
      previous.commands,
      [],
      'The fixture cursor cannot replay completed commands',
    );
    assert.equal(previous.sourceRevision, release.source.commit);
    assert.equal(previous.releaseVersion, release.release.version);
    assert.equal(previous.manifestSha256, release.manifestSha256);
    assert.equal(previous.frameworkCohortDigest, release.cohortDigest);
    assert.deepEqual(
      previous.fixture,
      fixture,
      'Recorded fixture sources differ from the owning producer',
    );
    sourceRoot = confinedPath(priorRoot, 'consumer');
    assert.notEqual(path.resolve(sourceRoot), path.resolve(consumer));
    reusedFixture = {
      qualification: 'verified-prior-materialized-source-only',
      sourceRoot,
      priorReceipt: {
        ...receiptEvidence,
        path: priorReceipt,
        text: bytes.toString('utf8'),
      },
    };
  }
  const sources = fixture
    .filter(item => item.path !== 'package.json.template')
    .map(item => {
      const source = confinedPath(sourceRoot, item.path);
      assert.deepEqual(
        fileEvidence(source, sourceRoot),
        item,
        `Retained fixture source differs: ${item.path}`,
      );
      const bytes = fs.readFileSync(source);
      assert.equal(
        sha256(bytes),
        item.sha256,
        `Fixture source changed while reading: ${item.path}`,
      );
      return { item, bytes };
    });
  // Authenticate every source before creating any part of the new consumer.
  for (const { item, bytes } of sources) {
    const destination = confinedPath(consumer, item.path);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes, { flag: 'wx' });
  }
  return { fixture, ...(reusedFixture !== undefined ? { reusedFixture } : {}) };
}

/**
 * @typedef {Record<string,string>} Pins
 * @param {{artifactRoot:string, packages:Release['packages'], sidecars:Release['sidecars'], tools:{pnpm:string}, release:{version:string}}} release
 * @param {{name:string, packageManager?:string, version?:string, dependencies:Pins,devDependencies:Pins,optionalDependencies?:Pins}} template
 */
export function releaseConsumerInputs(release, template) {
  const packages = new Map(
    release.packages.map(item => [item.sourceName, item]),
  );
  /** @param {string} name */
  const packed = name => {
    const item = packages.get(name);
    assert(item, `Required package absent from final cohort: ${name}`);
    const inspection = inspectNpmTarball(
      readVerifiedPackageArtifactBytes(item, item.artifactPath),
    );
    assert.equal(inspection.packageJson.name, item.targetName);
    assert.equal(inspection.packageJson.version, item.version);
    return { ...item, packageJson: inspection.packageJson };
  };
  /** @param {unknown} value
   * @param {string} label */
  const exact = (value, label) => {
    assert(
      typeof value === 'string' &&
        /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(value),
      `${label} must be an authenticated exact version`,
    );
    return value;
  };
  /** @param {unknown} value
   * @param {string} label */
  const reactPin = (value, label) => {
    const match =
      typeof value === 'string'
        ? /^\^?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/u.exec(value)
        : null;
    assert(
      match !== null && match[0] === value,
      `${label} must be an authenticated exact or single-caret numeric version`,
    );
    assert(match[1] !== undefined);
    return match[1];
  };
  const manifest = structuredClone(template);
  manifest.packageManager = `pnpm@${release.tools.pnpm}`;
  manifest.version = release.release.version;
  manifest.devDependencies['@modern-js/ultramodern-create'] = 'cohort';
  manifest.devDependencies['@modern-js/app-tools-extensions'] = 'cohort';
  for (const block of [manifest.dependencies, manifest.devDependencies]) {
    for (const name of Object.keys(block ?? {})) {
      if (!name.startsWith('@modern-js/')) continue;
      const item = packed(name);
      block[name] = `npm:${item.targetName}@${item.version}`;
    }
  }
  const create = packed('@modern-js/ultramodern-create');
  const builder = packed('@modern-js/builder');
  const tanstack = packed('@modern-js/plugin-tanstack');
  const runtime = packed('@modern-js/runtime');
  const render = packed('@modern-js/render');
  /** @type {Pins} */
  const exactPackages = {};
  const reactVersion = reactPin(
    create.packageJson.dependencies?.['react'],
    'react',
  );
  const reactDomVersion = reactPin(
    create.packageJson.dependencies?.['react-dom'],
    'react-dom',
  );
  assert.equal(
    reactVersion,
    reactDomVersion,
    'React and React DOM consumer pins must match',
  );
  for (const name of ['react', 'react-dom']) {
    manifest.dependencies[name] = reactVersion;
    exactPackages[name] = reactVersion;
  }
  const rsc = exact(
    builder.packageJson.peerDependencies?.['react-server-dom-rspack'],
    'RSC runtime',
  );
  assert.equal(
    render.packageJson.peerDependencies?.['react-server-dom-rspack'],
    rsc,
  );
  assert.equal(
    tanstack.packageJson.peerDependencies?.['react-server-dom-rspack'],
    rsc,
  );
  manifest.dependencies['react-server-dom-rspack'] = rsc;
  manifest.devDependencies['rsbuild-plugin-rsc'] = exact(
    builder.packageJson.peerDependencies?.['rsbuild-plugin-rsc'],
    'RSC compiler',
  );
  exactPackages['react-server-dom-rspack'] = rsc;
  exactPackages['rsbuild-plugin-rsc'] =
    manifest.devDependencies['rsbuild-plugin-rsc'];
  // The host supplies TanStack peers. The version alone would install the
  // registry build instead of the corrected archive used by generated apps.
  const metadata = create.packageJson['ultramodern'];
  const adapter = tanstack.packageJson['ultramodern'];
  assert(
    metadata !== null &&
      typeof metadata === 'object' &&
      'supportArtifacts' in metadata &&
      'nativeArtifacts' in metadata,
  );
  assert(
    adapter !== null &&
      typeof adapter === 'object' &&
      'supportArtifacts' in adapter &&
      'nativeArtifacts' in adapter,
  );
  const support = supportProtocol.validateDescriptor(metadata.supportArtifacts);
  const native = validateNative(metadata.nativeArtifacts);
  assert.deepEqual(adapter.supportArtifacts, support);
  assert.deepEqual(adapter.nativeArtifacts, native);
  for (const [name, artifact] of Object.entries({
    '@tanstack/react-router': support.packages['@tanstack/react-router'],
    '@tanstack/router-core': native.packages['@tanstack/router-core'],
  })) {
    const pin = exact(tanstack.packageJson.peerDependencies?.[name], name);
    assert(artifact !== undefined);
    assert.equal(
      pin,
      artifact.version,
      `${name} peer does not match the admitted archive`,
    );
    manifest.dependencies[name] = artifact.request;
    exactPackages[name] = pin;
  }
  const router = exact(
    runtime.packageJson.dependencies?.['react-router'],
    'react-router',
  );
  manifest.dependencies['react-router'] = router;
  exactPackages['react-router'] = router;
  /** @type {Pins} */
  const overrides = {};
  /** @type {{name:string,dependencies?:Pins,optionalDependencies?:Pins}[]} */
  const consumerManifests = [manifest];
  for (const item of release.packages) {
    consumerManifests.push(
      inspectNpmTarball(
        readVerifiedPackageArtifactBytes(item, item.artifactPath),
      ).packageJson,
    );
    overrides[item.sourceName] = `npm:${item.targetName}@${item.version}`;
    overrides[item.targetName] = item.version;
  }
  if (release.sidecars != null) {
    const sidecars = verifySidecarArtifacts(release.artifactRoot, {
      manifestPath: path.basename(release.sidecars.manifestPath),
      sha256: sha256(release.sidecars.manifestBytes),
    });
    assert(sidecars !== null);
    for (const item of sidecars.packages) {
      overrides[item.name] = item.version;
      consumerManifests.push(item.packageJson);
    }
    const byName = new Map(sidecars.packages.map(item => [item.name, item]));
    /** @type {typeof byName} */
    const sidecarAliases = new Map();
    const exactDeclarations = [];
    for (const parent of consumerManifests) {
      for (const block of [parent.dependencies, parent.optionalDependencies]) {
        for (const [name, specifier] of Object.entries(block ?? {})) {
          const target =
            typeof specifier === 'string'
              ? /^npm:(@[^/]+\/[^@]+|[^@]+)@.+$/u.exec(specifier)?.[1]
              : undefined;
          if (
            target === undefined &&
            /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(specifier)
          )
            exactDeclarations.push({ owner: parent.name, name, specifier });
          if (target === undefined) continue;
          const sidecar = byName.get(target);
          if (sidecar === undefined) continue;
          assert.equal(
            specifier,
            `npm:${sidecar.name}@${sidecar.version}`,
            `Sidecar dependency must match the authenticated version: ${parent.name} ${name}`,
          );
          assert(
            overrides[name] === undefined || overrides[name] === specifier,
            `Conflicting authenticated sidecar alias: ${name}`,
          );
          overrides[name] = specifier;
          sidecarAliases.set(name, sidecar);
        }
      }
    }
    // A sidecar alias is the owning framework package's own dependency; it
    // must not silently replace another authenticated package's exact pin
    // (an MF sidecar may pin an older version of the same dependency).
    // Generated workspaces carry no such override, so neither does the proof.
    for (const { name, specifier } of exactDeclarations) {
      const sidecar = sidecarAliases.get(name);
      if (sidecar !== undefined && sidecar.version !== specifier)
        delete overrides[name];
    }
  }
  const inspection = inspectNpmTarball(
    readVerifiedPackageArtifactBytes(create, create.artifactPath),
  );
  const policy = inspection.fileContents
    .get('template-workspace/pnpm-workspace.yaml.handlebars')
    ?.toString('utf8');
  assert(policy, 'Authenticated generator pnpm workspace policy is missing');
  const allowBlock = /^allowBuilds:\n(?:[ \t]+[^\n]*\n?)+/mu.exec(policy)?.[0];
  assert(allowBlock, 'Authenticated generator allowBuilds policy is missing');
  const allowBuilds = parse(allowBlock).allowBuilds;
  assert(Object.values(allowBuilds).every(value => typeof value === 'boolean'));
  assert(/^strictDepBuilds:\s*true\s*$/mu.test(policy));
  return {
    manifest,
    exactPackages,
    workspaceYaml: stringify({
      packages: [],
      overrides,
      autoInstallPeers: false,
      engineStrict: true,
      verifyDepsBeforeRun: 'error',
      packageImportMethod: 'clone-or-copy',
      strictDepBuilds: true,
      allowBuilds,
    }),
  };
}

/**
 * @param {string} outputRoot
 * @param {{name:string, main:string, compatibility_date:string, compatibility_flags:string[], assets:{binding:string,directory:string,run_worker_first?:boolean}}} wrangler
 */
export function workerOptions(outputRoot, wrangler) {
  assert(typeof wrangler.name === 'string' && wrangler.name.length > 0);
  assert(typeof wrangler.compatibility_date === 'string');
  assert(Array.isArray(wrangler.compatibility_flags));
  assert(typeof wrangler.assets?.binding === 'string');
  const main = confinedPath(outputRoot, wrangler.main);
  const paths = [main];
  for (const directory of ['server', 'worker']) {
    const root = path.join(outputRoot, directory);
    if (fs.existsSync(root))
      paths.push(
        ...ordinaryFiles(root).filter(file => /\.(?:c|m)?js$/u.test(file)),
      );
  }
  const modules = [...new Set(paths)].map(file => ({
    type: file.endsWith('.cjs') ? 'CommonJS' : 'ESModule',
    path: file,
  }));
  for (const module of modules) assert(fs.lstatSync(module.path).isFile());
  return {
    name: wrangler.name,
    modules,
    modulesRoot: outputRoot,
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    assets: {
      binding: wrangler.assets.binding,
      directory: confinedPath(outputRoot, wrangler.assets.directory),
      routerConfig: {
        has_user_worker: true,
        invoke_user_worker_ahead_of_assets:
          wrangler.assets.run_worker_first !== false,
      },
    },
  };
}
