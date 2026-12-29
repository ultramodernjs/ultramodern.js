#!/usr/bin/env node
// Packed-release acceptance: the renderer fixture apps, rebuilt from a packed
// cohort the way a user gets them, must pass the same behavior specs as the
// workspace apps.
//
//   /Users/satan/bin/owned-temp-dir --run renderer-release -- \
//     node scripts/ultramodern-renderers/release.mjs \
//       (--version <x.y.z-ultramodern.N> | --cohort-dir <dir>) \
//       [--renderers react,solid,octane] [--with worker,rsc,mf]
//       [--browser-dependency-root <existing installed Playwright owner>]
//       [--required-features --native-inputs <authenticated native archive inputs.json>]
//       [--tractor-source <tractor demo checkout> [--tractor-revision <rev>]]
//
// The required renderer features can also be executed and sealed by two
// different CI jobs, so the ERP acceptance they bind to runs concurrently
// instead of before them:
//
//   --emit-rows <file>  execute every row, then write {rows, evidenceRoot,
//                       registryUrl, binding, runIdentity} instead of the
//                       receipt. Needs --work-dir; rejects the receipt options.
//   --rows <file>       execute nothing: bind that file's rows to the ERP
//                       receipt and write the feature receipt. The evidence
//                       must be restored under the recorded absolute
//                       evidenceRoot, which is --work-dir/logs.
//
// For each renderer: generate a workspace with the packed create CLI,
// (Solid, Octane) build and serve its untouched starter, put the
// tests/integration/renderer-<r> app into its shell, install from a local
// registry without release-age waits, recapture the shell's delivery
// unit from the fixture config (sync-delivery-unit), check the installed cohort is
// the packed bytes, typecheck, and run the specs. Solid and Octane also install
// an ordinary fixture outside the generated topology to prove portable Node
// deployment; this does not qualify the generated shell's release envelope.
// Native Module Federation proofs separately install the host and remote from
// the candidate cohort. Then the React runners in scripts/ultramodern-production-readiness: worker
// custom entries and RSC on workerd, Module Federation lifecycle, and (with
// --tractor-source, a Tractor repository containing the pinned
// scripts/ultramodern-publish/tractor-baseline-revision) the Tractor
// downstream adoption of that exact baseline, or of --tractor-revision (any
// revision of the source checkout, e.g. a local adoption commit) when given.
// Prints a PASS/FAIL/SKIP table and exits 1 on any failure.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { assertAcceptanceReceipt } from '../ultramodern-production-readiness/published-create-proof/acceptance-receipt.mjs';
import { claimPort } from '../ultramodern-production-readiness/renderer-mf-lifecycle-proof/port-lease.mjs';
import { runWorkerDispatchProbe } from '../ultramodern-production-readiness/renderer-worker-lifecycle-proof/probe.mjs';
import { readReleaseManifest } from '../ultramodern-publish/lib/source-create-proof/release-manifest.mjs';
import { startEphemeralRegistry } from '../ultramodern-publish/lib/source-create-proof/runtime-proof/registry.mjs';
import { createRendererAcceptanceEnv } from './acceptance-env.mjs';
import { resolveBrowserDependencyRoot } from './browser-dependencies.mjs';
import {
  assertRendererFeatureRow,
  rendererAcceptanceRegistryUrl,
  rendererFeatureBinding,
  requiredRendererFeatureRows,
  writeRendererFeatureReceipt,
} from './feature-gates.mjs';
import { checkInstalledCohort, readCohort } from './installed-cohort.mjs';
import { runPackedNativeFederationGeneratedProof } from './native-federation-generated.mjs';
import {
  installedBin,
  packedCompilerRequests,
  runPackedNativeFederationProof,
} from './native-federation-packed.mjs';
import { octaneTypecheckEvidenceEnv } from './octane-cli-evidence.mjs';
import { diagnoseOctaneTypecheck } from './octane-router-probe.mjs';
import {
  createReleaseSteps,
  oneAtATime,
  rendererFeatureRowLanes,
  runLanes,
  settled,
} from './release-steps.mjs';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const allRenderers = ['react', 'solid', 'octane'];
const allRunners = ['worker', 'rsc', 'mf'];

const { values: opts } = parseArgs({
  options: {
    version: { type: 'string' },
    'cohort-dir': { type: 'string' },
    renderers: { type: 'string', default: allRenderers.join(',') },
    with: { type: 'string', default: allRunners.join(',') },
    'tractor-source': { type: 'string' },
    'tractor-revision': { type: 'string' },
    'browser-executable': { type: 'string' },
    'browser-dependency-root': { type: 'string' },
    'work-dir': { type: 'string' },
    'required-features': { type: 'boolean', default: false },
    'native-inputs': { type: 'string' },
    'acceptance-mode': { type: 'string', default: 'source' },
    'acceptance-receipt': { type: 'string' },
    'source-feature-receipt': { type: 'string' },
    'source-acceptance-receipt': { type: 'string' },
    'feature-receipt': { type: 'string' },
    'emit-rows': { type: 'string' },
    rows: { type: 'string' },
    'run-identity': { type: 'string' },
    'registry-url': { type: 'string', default: 'https://registry.npmjs.org/' },
  },
});
const rendererFeatureRowsSchema =
  'bleedingdev.ultramodern.renderer-feature-rows';
// row -> [renderer whose installed consumer it reads, module, export]
/** @satisfies {Record<string, [string, string, string]>} */
const rendererFeatureRowProofs = {
  'localized-navigation': [
    'octane',
    './native-localized-navigation.mjs',
    'runPackedLocalizedNavigationProof',
  ],
  'generated-solid': [
    'solid',
    './native-solid-generated.mjs',
    'runPackedGeneratedSolidProof',
  ],
  'dev-refresh': [
    'octane',
    './native-federation-dev.mjs',
    'runPackedNativeFederationDevProof',
  ],
  'prebuilt-worker': [
    'octane',
    './native-federation-worker.mjs',
    'runPackedNativeFederationWorkerProof',
  ],
  'generated-worker': [
    'octane',
    './native-federation-generated-worker.mjs',
    'runPackedNativeFederationGeneratedWorkerProof',
  ],
};
const renderers = opts.renderers.split(',').map(name => name.trim());
for (const renderer of renderers)
  if (!allRenderers.includes(renderer))
    throw new Error(`Unknown renderer ${renderer}`);
const runners = opts.with
  .split(',')
  .map(name => name.trim())
  .filter(Boolean);
for (const runner of runners)
  if (!allRunners.includes(runner)) throw new Error(`Unknown runner ${runner}`);
/**
 * @param {string | undefined} value
 * @returns {value is string}
 */
function nonempty(value) {
  return value !== undefined && value.length > 0;
}
if (nonempty(opts.version) === nonempty(opts['cohort-dir']))
  throw new Error('Pass exactly one of --version or --cohort-dir');
if (nonempty(opts['tractor-revision']) && !nonempty(opts['tractor-source']))
  throw new Error('--tractor-revision needs --tractor-source');
if (!['source', 'published'].includes(opts['acceptance-mode']))
  throw new Error('--acceptance-mode must be source or published');
if (opts['emit-rows'] !== undefined && opts.rows !== undefined)
  throw new Error('Pass at most one of --emit-rows or --rows');
if (opts['emit-rows'] !== undefined) {
  if (!opts['required-features'])
    throw new Error('--emit-rows needs --required-features');
  // The sealing job reconstructs this exact directory, so it cannot be a
  // temporary one this process invents.
  if (opts['work-dir'] === undefined || opts['work-dir'].trim().length === 0)
    throw new Error('--emit-rows needs --work-dir');
  if (opts['acceptance-receipt'] !== undefined)
    throw new Error('--emit-rows writes no receipt; drop --acceptance-receipt');
  if (opts['feature-receipt'] !== undefined)
    throw new Error('--emit-rows writes no receipt; drop --feature-receipt');
}
/** @param {Exclude<keyof typeof opts, 'required-features'>} option */
function requiredFeatureOption(option) {
  const value = opts[option];
  if (value === undefined || value.trim().length === 0) {
    const flag = opts.rows !== undefined ? '--rows' : '--required-features';
    throw new Error(`${flag} needs --${option}`);
  }
  return value;
}
if (opts.rows !== undefined) {
  requiredFeatureOption('rows');
  if (opts['required-features'])
    throw new Error('--rows seals executed rows and runs none of them');
  if (opts['acceptance-mode'] !== 'source')
    throw new Error('--rows seals source acceptance only');
  requiredFeatureOption('work-dir');
}
if (opts.rows !== undefined || opts['required-features']) {
  requiredFeatureOption('cohort-dir');
  requiredFeatureOption('run-identity');
  if (opts['emit-rows'] === undefined) {
    requiredFeatureOption('acceptance-receipt');
    requiredFeatureOption('feature-receipt');
  } else requiredFeatureOption('emit-rows');
}
if (opts['required-features']) {
  requiredFeatureOption('native-inputs');
  if (!['solid', 'octane'].every(renderer => renderers.includes(renderer)))
    throw new Error('Required renderer features need Solid and Octane');
  if (opts['acceptance-mode'] === 'published') {
    requiredFeatureOption('source-feature-receipt');
    requiredFeatureOption('source-acceptance-receipt');
  }
}

const workDir = fs.realpathSync(
  opts['work-dir'] ??
    process.env['OWNED_TEMP_DIR'] ??
    fs.mkdtempSync(path.join(os.tmpdir(), 'renderer-release-')),
);
// Children must not inherit a NODE_PATH from another checkout, and need a
// canonical TMPDIR (/var/folders is a symlink).
delete process.env['NODE_PATH'];
process.env['TMPDIR'] = `${workDir}/`;
const logs = path.join(workDir, 'logs');
fs.mkdirSync(logs, { recursive: true });

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
const nativeFederationCancellation = new AbortController();
// Every native proof in flight; a signal waits for all of them.
/** @type {Set<Promise<unknown>>} */
const activeNativeFederation = new Set();
/**
 * @template T
 * @param {Promise<T>} run
 */
async function awaitNativeFederation(run) {
  activeNativeFederation.add(run);
  try {
    return await run;
  } finally {
    activeNativeFederation.delete(run);
  }
}
/** @type {{env: Record<string, string | undefined>, stop?: () => Promise<void>} | undefined} */
let registry;
async function stopAll() {
  for (const child of children) child.kill('SIGTERM');
  await registry?.stop?.();
}
/** Runs a command, logging to logs/<log>.log; rejects with the log tail.
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, log: string}} options
 * @returns {Promise<void>}
 */
function sh(command, args, { cwd = root, env = process.env, log }) {
  const file = path.join(logs, `${log}.log`);
  return new Promise((resolve, reject) => {
    const out = fs.openSync(file, 'w');
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', out, out],
    });
    fs.closeSync(out);
    children.add(child);
    child.once('error', reject);
    child.once('close', code => {
      children.delete(child);
      if (code === 0) {
        return resolve();
      }
      const tail = fs.readFileSync(file, 'utf8').trim().split('\n');
      reject(
        new Error(
          `${path.basename(command)} ${args.join(' ')} exited ${code} (${file})\n${tail.slice(-25).join('\n')}`,
        ),
      );
    });
  });
}

// A bare `assert(value)` reports only "The expression evaluated to a falsy
// value". Name the failing assertion by its source location and lines.
/** @param {{stack?: unknown}} error */
function assertionSource(error) {
  const frame = /(?:file:\/\/)?(\/[^\s():]+):(\d+):\d+/u.exec(
    String(error.stack ?? '')
      .split('\n')
      .slice(1)
      .join('\n'),
  );
  if (frame?.[1] === undefined) return undefined;
  const [, file, line] = frame;
  const at = Number(line);
  /** @type {string[]} */
  let excerpt = [];
  try {
    excerpt = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .slice(Math.max(0, at - 3), at + 2)
      .map((text, index) => {
        const number = Math.max(1, at - 2) + index;
        return `${number === at ? '>' : ' '} ${number} | ${text}`;
      });
  } catch {}
  return {
    location: `${path.relative(root, file)}:${at}`,
    excerpt: excerpt.join('\n'),
  };
}

/**
 * @param {unknown} item
 * @param {string} key
 * @returns {unknown}
 */
function failureField(item, key) {
  return item === null || item === undefined
    ? undefined
    : Reflect.get(Object(item), key);
}

/** @param {unknown} error */
function describeFailure(error) {
  /** @type {unknown[]} */
  const failures = [
    error,
    ...(error instanceof AggregateError ? error.errors : []),
  ];
  const sources = failures
    .filter(item => failureField(item, 'code') === 'ERR_ASSERTION')
    .map(item => assertionSource({ stack: failureField(item, 'stack') }))
    .filter(source => source !== undefined);
  const message = String(failureField(error, 'message') ?? error).split(
    '\n',
  )[0];
  return {
    summary:
      sources[0] !== undefined ? `${sources[0].location}: ${message}` : message,
    detail: [
      ...failures.map(item => String(failureField(item, 'stack') ?? item)),
      ...sources.map(
        ({ location, excerpt }) => `Assertion at ${location}\n${excerpt}`,
      ),
    ].join('\n'),
  };
}

const { step, results, table } = createReleaseSteps({ describeFailure });

/** @param {string} file */
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
/**
 * @param {string} file
 * @param {unknown} value
 */
const writeJson = (file, value) =>
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

/**
 * @typedef {ReturnType<typeof readReleaseManifest>} Release
 * @typedef {Record<string, string>} Dependencies
 * @typedef {{dependencies?: Dependencies, devDependencies?: Dependencies}} FixturePackage
 */

/** Copies authored fixture source into an operation-owned app directory.
 * @param {string} appRoot
 * @param {string} renderer
 * @returns {FixturePackage}
 */
function copyFixtureSource(appRoot, renderer) {
  const fixture = path.join(root, 'tests/integration', `renderer-${renderer}`);
  fs.rmSync(path.join(appRoot, 'src'), { recursive: true, force: true });
  fs.cpSync(path.join(fixture, 'src'), path.join(appRoot, 'src'), {
    recursive: true,
  });
  for (const file of ['modern.config.ts', 'tsconfig.json'])
    fs.copyFileSync(path.join(fixture, file), path.join(appRoot, file));
  return readJson(path.join(fixture, 'package.json'));
}

/**
 * @param {Dependencies | undefined} deps
 * @param {Release} release
 * @param {Dependencies} [written]
 */
function resolveFixtureDependencies(deps, release, written = {}) {
  const cohort = new Map(
    release.packages.map(item => [
      item.sourceName,
      `npm:${item.targetName}@${item.version}`,
    ]),
  );
  return Object.fromEntries(
    Object.entries(deps ?? {}).map(([name, spec]) => {
      const hasWritten = Boolean(written[name]);
      if (hasWritten) return [name, written[name]];
      if (spec.startsWith('workspace:')) {
        if (!cohort.has(name)) throw new Error(`${name} is not in the cohort`);
        return [name, cohort.get(name)];
      }
      return [name, spec];
    }),
  );
}

/** The generated shell keeps its metadata and generator-written dependencies.
 * @param {string} appRoot
 * @param {string} renderer
 * @param {Release} release
 */
function overlayFixture(appRoot, renderer, release) {
  const app = copyFixtureSource(appRoot, renderer);
  /** @type {FixturePackage} */
  const generated = readJson(path.join(appRoot, 'package.json'));
  const written = { ...generated.dependencies, ...generated.devDependencies };
  writeJson(path.join(appRoot, 'package.json'), {
    ...generated,
    dependencies: {
      ...generated.dependencies,
      ...resolveFixtureDependencies(app.dependencies, release, written),
    },
    devDependencies: {
      ...generated.devDependencies,
      ...resolveFixtureDependencies(app.devDependencies, release, written),
      typescript: written['typescript'],
    },
  });
}

/** Resolves the create CLI the generated workspace installed (an npm: alias).
 * @param {string} workspace
 */
function installedCreateBin(workspace) {
  const packageRoot = fs.realpathSync(
    path.join(workspace, 'node_modules/@modern-js/ultramodern-create'),
  );
  const { bin } = readJson(path.join(packageRoot, 'package.json'));
  return path.join(packageRoot, bin['ultramodern-create']);
}

/**
 * Builds and serves the generated app before the fixture replaces it: the
 * untouched starter must build, and its server must answer / with the
 * renderer's own markup.
 *
 * @param {string} appRoot
 * @param {string} renderer
 * @param {NodeJS.ProcessEnv} env
 */
async function checkStarter(appRoot, renderer, env) {
  const bin = installedBin(appRoot);
  await sh(process.execPath, [bin, 'build'], {
    cwd: appRoot,
    env: { ...env, NODE_ENV: 'production' },
    log: `${renderer}-starter-build`,
  });
  // Claimed, not merely free: starters and feature rows run side by side, and
  // the claim keeps this port ours from here until the starter is stopped.
  const claim = await claimPort();
  const { port } = claim;
  const out = fs.openSync(
    path.join(logs, `${renderer}-starter-serve.log`),
    'w',
  );
  // Unbind in the statement before the server that binds this port starts.
  await claim.release();
  const server = spawn(process.execPath, [bin, 'serve'], {
    cwd: appRoot,
    env: { ...env, NODE_ENV: 'production', PORT: String(port) },
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
  children.add(server);
  try {
    const deadline = Date.now() + 60_000;
    let response;
    while (response === undefined) {
      if (server.exitCode !== null)
        throw new Error(`serve exited ${server.exitCode}`);
      response = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { accept: 'text/html' },
      }).catch(() => undefined);
      if (response === undefined) {
        if (Date.now() > deadline) throw new Error('serve did not start');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    const html = await response.text();
    if (response.status !== 200)
      throw new Error(`GET / answered ${response.status}`);
    for (const marker of [
      `data-renderer="${renderer}"`,
      'data-testid="native-route"',
    ])
      if (!html.includes(marker)) throw new Error(`GET / lacks ${marker}`);
  } finally {
    server.kill('SIGTERM');
    children.delete(server);
    await claim.free();
  }
}

/** Chrome for the runners: --browser-executable, then puppeteer's own. */
function browserExecutable() {
  if (nonempty(opts['browser-executable']))
    return path.resolve(opts['browser-executable']);
  if (nonempty(process.env['PUPPETEER_EXECUTABLE_PATH']))
    return process.env['PUPPETEER_EXECUTABLE_PATH'];
  // The same Playwright Chromium the shared renderer specs launch.
  const executable = createRequire(path.join(playwrightRoot(), 'package.json'))(
    'playwright-core',
  ).chromium.executablePath();
  if (!fs.existsSync(executable))
    throw new Error(
      `Playwright Chromium is not installed at ${executable}; run \`pnpm --dir tests exec playwright install chromium\``,
    );
  return executable;
}

/** A directory that resolves the workspace's playwright-core (MF runner). */
function playwrightRoot() {
  return resolveBrowserDependencyRoot(
    opts['browser-dependency-root'] ?? path.join(root, 'tests'),
  );
}

async function accept() {
  let cohortDir = opts['cohort-dir'] && path.resolve(opts['cohort-dir']);
  // The publish preparer only writes under .modern/bleedingdev-publish; a
  // cohort this run builds is removed again when the run ends.
  /** @type {string | undefined} */
  let ownedCohortRoot;
  /** @type {ReturnType<typeof readReleaseManifest>} */
  let release;
  /** @type {ReturnType<typeof readCohort> | undefined} */
  let cohort;
  /** @type {string} */
  let storeDir;
  /** @type {string} */
  let createRoot;
  /** @type {string} */
  let acceptanceRegistryUrl;
  /** @type {Record<string, {workspace: string, appRoot: string}>} */
  const apps = {};
  const env = { ...process.env };
  try {
    const cohortReady = await step('cohort', async () => {
      if (!nonempty(cohortDir)) {
        assert(nonempty(opts.version));
        ownedCohortRoot = path.join(
          root,
          '.modern/bleedingdev-publish/build',
          `renderer-release-${opts.version}`,
        );
        fs.rmSync(ownedCohortRoot, { recursive: true, force: true });
        cohortDir = path.join(ownedCohortRoot, 'build');
        await sh('pnpm', ['ultramodern:build-bleedingdev-publish'], {
          log: 'cohort-build',
        });
        await sh(
          'pnpm',
          [
            'ultramodern:prepare-bleedingdev-publish',
            '--',
            '--version',
            opts.version,
            '--scope',
            'bleedingdev',
            '--prefix',
            'modern-js-',
            '--tag',
            'latest',
            '--include-sidecars',
            '--out',
            cohortDir,
          ],
          { log: 'cohort-prepare' },
        );
      }
      release = readReleaseManifest({
        manifestPath: path.join(cohortDir, 'manifest.json'),
      });
      cohort = readCohort(release.manifestPath);
    });

    /** @type {string} */
    let createBin;
    await step(
      'registry + create install',
      async () => {
        storeDir = execFileSync('pnpm', ['store', 'path'], {
          cwd: workDir,
          encoding: 'utf8',
        }).trim();
        if (opts['acceptance-mode'] === 'published') {
          acceptanceRegistryUrl = rendererAcceptanceRegistryUrl('published', {
            publishedRegistryUrl: opts['registry-url'],
          });
          registry = {
            env: {
              npm_config_registry: acceptanceRegistryUrl,
              pnpm_config_registry: acceptanceRegistryUrl,
            },
          };
        } else {
          const sourceRegistry = await startEphemeralRegistry({
            release,
            releaseDir: release.artifactRoot,
            rootDir: path.join(workDir, 'registry'),
            storeDir,
          });
          registry = sourceRegistry;
          acceptanceRegistryUrl = rendererAcceptanceRegistryUrl('source', {
            sourceRegistry,
          });
        }
        Object.assign(
          env,
          createRendererAcceptanceEnv(env, {
            mode: opts['acceptance-mode'],
            release,
            registryEnv: registry.env,
            storeDir,
          }),
        );
        createRoot = path.join(workDir, 'create');
        fs.mkdirSync(createRoot);
        const { targetName, version } = release.createPackage;
        writeJson(path.join(createRoot, 'package.json'), {
          private: true,
          dependencies: { [targetName]: version },
        });
        const { allowBuilds } = parseYaml(
          fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
        );
        fs.writeFileSync(
          path.join(createRoot, 'pnpm-workspace.yaml'),
          stringifyYaml({
            packages: ['.'],
            allowBuilds,
            minimumReleaseAge: 0,
          }),
        );
        await sh('pnpm', ['install'], {
          cwd: createRoot,
          env,
          log: 'create-install',
        });
        const packageRoot = path.join(createRoot, 'node_modules', targetName);
        checkInstalledCohort({ appRoot: createRoot, cohort });
        createBin = path.join(
          packageRoot,
          readJson(path.join(packageRoot, 'package.json')).bin[
            'ultramodern-create'
          ],
        );
      },
      cohortReady,
    );

    // Each renderer's chain runs beside the others, and every feature row
    // starts once the consumer it reads is in place (rendererFeatureRowLanes).
    // The spec runs share one rstest cwd and config, so they take turns.
    const specsOneAtATime = oneAtATime();
    /**
     * @param {string} renderer
     * @param {{settle: () => void}} installed
     */
    const prepareRenderer = async (renderer, installed) => {
      const workspace = path.join(workDir, `app-${renderer}`);
      /** @type {string} */
      let appRoot;
      let ready = await step(
        `${renderer} generate`,
        async () => {
          await sh(
            process.execPath,
            [createBin, workspace, '--renderer', renderer, '--no-agents-md'],
            { cwd: workDir, env, log: `${renderer}-generate` },
          );
          const topology = readJson(
            path.join(workspace, 'topology/reference-topology.json'),
          );
          appRoot = path.join(workspace, topology.shell.path);
        },
        Boolean(createBin),
      );
      if (renderer !== 'react')
        ready = await step(
          `${renderer} starter`,
          async () => {
            await sh('pnpm', ['install'], {
              cwd: workspace,
              env,
              log: `${renderer}-starter-install`,
            });
            await checkStarter(appRoot, renderer, env);
          },
          ready,
        );
      ready = await step(
        `${renderer} overlay`,
        async () => overlayFixture(appRoot, renderer, release),
        ready,
      );
      // The authored fixture can add dependencies after the starter install.
      // Resolve those requests under the same trust policy,
      // then prove the actual installation consumes that lock unchanged.
      ready = await step(
        `${renderer} resolve fixture`,
        () =>
          sh('pnpm', ['install', '--lockfile-only', '--no-frozen-lockfile'], {
            cwd: workspace,
            env,
            log: `${renderer}-resolve-fixture`,
          }),
        ready,
      );
      ready = await step(
        `${renderer} install`,
        () =>
          sh('pnpm', ['install', '--frozen-lockfile'], {
            cwd: workspace,
            env,
            log: `${renderer}-install`,
          }),
        ready,
      );
      // The fixture config replaces the one the generator captured the shell's
      // entries from (the starter names its main entry `main`, the fixture
      // keeps the default `index`). A user who edits modern.config that way
      // recaptures the delivery unit with the installed create CLI; so do we.
      ready = await step(
        `${renderer} sync delivery unit`,
        () =>
          sh(
            process.execPath,
            [
              installedCreateBin(workspace),
              'ultramodern',
              'sync-delivery-unit',
            ],
            { cwd: workspace, env, log: `${renderer}-sync` },
          ),
        ready,
      );
      ready = await step(
        `${renderer} installed = packed`,
        async () => {
          checkInstalledCohort({ appRoot, cohort });
          apps[renderer] = { workspace, appRoot };
        },
        ready,
      );
      installed.settle();
      /** @type {string | undefined} */
      let nodeDeployRoot;
      if (renderer !== 'react')
        ready = await step(
          `${renderer} node fixture`,
          async () => {
            nodeDeployRoot = path.join(workDir, `node-${renderer}`);
            for (let ancestor = workDir; ; ancestor = path.dirname(ancestor)) {
              for (const entry of [
                'node_modules',
                'topology/reference-topology.json',
              ])
                if (fs.existsSync(path.join(ancestor, entry)))
                  throw new Error(
                    `Ordinary Node fixture requires an isolated work directory; found ${path.join(ancestor, entry)}`,
                  );
              if (ancestor === path.dirname(ancestor)) break;
            }
            fs.mkdirSync(nodeDeployRoot);
            const app = copyFixtureSource(nodeDeployRoot, renderer);
            writeJson(path.join(nodeDeployRoot, 'package.json'), {
              ...app,
              dependencies: resolveFixtureDependencies(
                app.dependencies,
                release,
              ),
              devDependencies: {
                ...resolveFixtureDependencies(app.devDependencies, release),
                ...packedCompilerRequests(
                  readJson(path.join(appRoot, 'package.json')).devDependencies,
                ),
              },
            });
            const { allowBuilds } = parseYaml(
              fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
            );
            fs.writeFileSync(
              path.join(nodeDeployRoot, 'pnpm-workspace.yaml'),
              stringifyYaml({
                packages: ['.'],
                allowBuilds,
                packageImportMethod: 'clone-or-copy',
                minimumReleaseAge: 0,
              }),
            );
            await sh('pnpm', ['install'], {
              cwd: nodeDeployRoot,
              env,
              log: `${renderer}-node-install`,
            });
            checkInstalledCohort({ appRoot: nodeDeployRoot, cohort });
          },
          ready,
        );
      await step(
        `${renderer} compiler inputs`,
        () =>
          sh(
            process.execPath,
            [
              path.join(
                root,
                'scripts/ultramodern-renderers/octane-compiler-inputs.mjs',
              ),
              appRoot,
            ],
            { cwd: appRoot, env, log: `${renderer}-compiler-inputs` },
          ),
        ready && renderer === 'octane',
      );
      await step(
        `${renderer} typecheck`,
        () => {
          const typecheck = () =>
            sh('pnpm', ['run', 'typecheck'], {
              cwd: appRoot,
              env:
                renderer === 'octane'
                  ? octaneTypecheckEvidenceEnv(
                      appRoot,
                      path.join(logs, 'octane-typecheck-original'),
                      env,
                    )
                  : env,
              log: `${renderer}-typecheck`,
            });
          return renderer === 'octane'
            ? diagnoseOctaneTypecheck(typecheck, () =>
                sh(
                  process.execPath,
                  [
                    path.join(
                      root,
                      'scripts/ultramodern-renderers/octane-router-probe.mjs',
                    ),
                    appRoot,
                  ],
                  { cwd: appRoot, env, log: 'octane-native-router-probe' },
                ),
              )
            : typecheck();
        },
        ready,
      );
      // The specs build and serve the app with its installed bin.
      await specsOneAtATime(() =>
        step(
          `${renderer} specs`,
          () =>
            sh(
              process.execPath,
              [
                'node_modules/@rstest/core/bin/rstest.js',
                'run',
                '-c',
                'tests/rstest.config.mts',
                `integration/renderer-${renderer}/`,
              ],
              {
                env: {
                  ...process.env,
                  RENDERER_TARGET_DIR: appRoot,
                  RENDERER_TARGET_BIN: installedBin(appRoot),
                  ...(nonempty(nodeDeployRoot)
                    ? {
                        RENDERER_NODE_DEPLOY_DIR: nodeDeployRoot,
                        RENDERER_NODE_DEPLOY_BIN: installedBin(nodeDeployRoot),
                      }
                    : {}),
                },
                log: `${renderer}-specs`,
              },
            ),
          ready,
        ),
      );
    };
    /** @type {Partial<Record<keyof typeof rendererFeatureRowProofs, ReturnType<typeof assertRendererFeatureRow>>>} */
    const rows = {};
    const binding =
      cohort === undefined ? undefined : rendererFeatureBinding(cohort);
    /** @type {Parameters<typeof runPackedNativeFederationGeneratedProof>[0]['nativeInputs']} */
    const nativeInputs = nonempty(opts['native-inputs'])
      ? readJson(path.resolve(opts['native-inputs']))
      : undefined;
    const hasNativeInputs = Boolean(nativeInputs);
    /** @param {string} renderer */
    const nativeArchiveContext = renderer =>
      renderer === 'octane' && nativeInputs !== undefined && hasNativeInputs
        ? { nativeInputs }
        : {};
    /** @param {keyof typeof rendererFeatureRowProofs} row */
    const runFeatureRow = row =>
      step(row, async () => {
        assert(
          binding !== undefined,
          'Renderer proof requires a release cohort',
        );
        const [renderer, module, exported] = rendererFeatureRowProofs[row];
        if (apps[renderer] === undefined)
          throw new Error(`The installed ${renderer} consumer is unavailable`);
        const { allowBuilds } = parseYaml(
          fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
        );
        const run = (await import(module))[exported];
        if (typeof run !== 'function')
          throw new Error(`${row} has no installed proof entrypoint`);
        rows[row] = assertRendererFeatureRow(
          row,
          await awaitNativeFederation(
            run({
              renderer,
              ...nativeArchiveContext(renderer),
              consumerRoot: apps[renderer].appRoot,
              generatorConsumerRoot: createRoot,
              acceptanceMode: opts['acceptance-mode'],
              registryUrl: acceptanceRegistryUrl,
              storeDir,
              browserDependencyRoot:
                row === 'localized-navigation'
                  ? path.join(root, 'tests')
                  : playwrightRoot(),
              browserExecutable: browserExecutable(),
              manifestPath: release.manifestPath,
              pnpmExecutable: execFileSync('which', ['pnpm'], {
                encoding: 'utf8',
              }).trim(),
              workDir: path.join(workDir, `feature-${row}`),
              log: path.join(logs, `feature-${row}.log`),
              receiptPath: path.join(logs, `feature-${row}.receipt.json`),
              binding,
              env,
              signal: nativeFederationCancellation.signal,
              allowBuilds,
            }),
          ),
          binding,
          { evidenceRoot: logs },
        );
      });
    /** @type {Record<string, Promise<unknown>>} */
    const gates = {};
    const chains = renderers.map(renderer => {
      /** @type {{promise: Promise<unknown>, settle: (() => void) | undefined}} */
      const installed = settled();
      /** @type {{promise: Promise<unknown>, settle: (() => void) | undefined}} */
      const specs = settled();
      const markInstalled = installed.settle;
      const markSpecs = specs.settle;
      assert(
        typeof markInstalled === 'function' && typeof markSpecs === 'function',
      );
      gates[`${renderer} installed`] = installed.promise;
      gates[`${renderer} specs`] = specs.promise;
      return prepareRenderer(renderer, { settle: markInstalled }).finally(
        () => {
          markInstalled();
          markSpecs();
        },
      );
    });
    await Promise.all([
      ...chains,
      opts['required-features'] &&
        runLanes(rendererFeatureRowLanes, gates, runFeatureRow),
    ]);

    // The React runners need a browser, the shared store and the release.
    const owner = `renderer-release-${process.pid}`;
    /**
     * @param {string} name
     * @param {string} script
     * @param {() => string[]} [extraArgs]
     * @param {boolean} [enabled]
     */
    const proof = (name, script, extraArgs = () => [], enabled = true) =>
      step(
        name,
        async () => {
          const dir = path.join(workDir, name);
          await sh(
            process.execPath,
            [
              path.join(
                root,
                'scripts/ultramodern-production-readiness',
                script,
              ),
              '--manifest',
              release.manifestPath,
              '--expected-source-revision',
              release.source.commit,
              '--expected-version',
              release.release.version,
              '--store-dir',
              storeDir,
              '--work-dir',
              dir,
              '--receipt',
              path.join(dir, 'receipt.json'),
              '--browser-executable',
              browserExecutable(),
              '--owner',
              owner,
              '--owner-pid',
              String(process.pid),
              ...extraArgs(),
            ],
            { env, log: name },
          );
        },
        Boolean(storeDir) && runners.includes(name) && enabled,
      );
    await step(
      'worker',
      async () => {
        const dir = path.join(workDir, 'worker');
        fs.mkdirSync(dir);
        const react = apps['react'];
        assert(react !== undefined && cohort !== undefined);
        const receipt = await runWorkerDispatchProbe({
          workDir: dir,
          receiptPath: path.join(dir, 'receipt.json'),
          binding: {
            sourceRevision: cohort.sourceRevision,
            releaseVersion: cohort.release.version,
            manifestSha256: cohort.manifestSha256,
            frameworkCohortDigest: cohort.cohortDigest,
          },
          artifacts: {
            manifestPath: cohort.manifestPath,
            sourceRevision: cohort.sourceRevision,
            manifestSha256: cohort.manifestSha256,
            cohortDigest: cohort.cohortDigest,
          },
          qualifiedNode: process.execPath,
          applicationRoot: react.appRoot,
          consumerRoot: react.workspace,
          // pnpm links node_modules/<name> to its store copy; the probe
          // authenticates the generator's real package directory.
          generatorPackageRoot: fs.realpathSync(
            path.join(
              createRoot,
              'node_modules',
              release.createPackage.targetName,
            ),
          ),
          generatorConsumerRoot: createRoot,
          owner,
          ownerPid: process.pid,
          env,
        });
        if (receipt.status !== 'passed')
          throw new Error(receipt.error?.message ?? 'worker probe failed');
      },
      Boolean(apps['react']) && runners.includes('worker'),
    );
    await proof('rsc', 'react-rsc-worker-proof/main.mjs');
    await proof(
      'mf',
      'renderer-mf-lifecycle-proof/index.mjs',
      () => [
        '--qualified-node',
        process.execPath,
        '--pnpm-executable',
        execFileSync('which', ['pnpm'], { encoding: 'utf8' }).trim(),
        '--browser-dependency-root',
        playwrightRoot(),
      ],
      renderers.includes('react'),
    );
    for (const renderer of renderers.filter(name => name !== 'react'))
      for (const folder of ['mf', 'generated-mf'])
        await step(
          `${renderer} ${folder === 'mf' ? 'mf' : 'generated mf'}`,
          async () => {
            const { allowBuilds } = parseYaml(
              fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
            );
            const app = apps[renderer];
            assert(app !== undefined);
            const options = {
              renderer,
              consumerRoot: app.appRoot,
              manifestPath: release.manifestPath,
              pnpmExecutable: execFileSync('which', ['pnpm'], {
                encoding: 'utf8',
              }).trim(),
              workDir: path.join(workDir, `${folder}-${renderer}`),
              log: path.join(logs, `${renderer}-${folder}.log`),
              env,
              signal: nativeFederationCancellation.signal,
              allowBuilds,
            };
            const archive = nativeArchiveContext(renderer);
            await awaitNativeFederation(
              folder === 'mf'
                ? runPackedNativeFederationProof({
                    ...options,
                    contextExtras: archive,
                  })
                : runPackedNativeFederationGeneratedProof({
                    ...options,
                    ...archive,
                    generatorConsumerRoot: createRoot,
                    browserDependencyRoot: playwrightRoot(),
                    browserExecutable: browserExecutable(),
                  }),
            );
          },
          Boolean(apps[renderer]) && runners.includes('mf'),
        );
    if (opts['required-features']) {
      // --emit-rows stops here: the ERP receipt these rows bind to is produced
      // by a concurrent job, so another `release.mjs --rows` seals them.
      if (nonempty(opts['emit-rows']))
        await step('renderer feature rows', () => {
          assert.deepEqual(
            Object.keys(rows).sort(),
            Object.keys(requiredRendererFeatureRows).sort(),
            'Every renderer feature row must execute exactly once',
          );
          const file = path.resolve(requiredFeatureOption('emit-rows'));
          fs.mkdirSync(path.dirname(file), { recursive: true });
          writeJson(file, {
            schema: rendererFeatureRowsSchema,
            schemaVersion: 1,
            mode: opts['acceptance-mode'],
            runIdentity: requiredFeatureOption('run-identity'),
            registryUrl: acceptanceRegistryUrl,
            evidenceRoot: logs,
            binding,
            rows,
          });
        });
      else
        await step('renderer feature acceptance receipt', async () => {
          assertAcceptanceReceipt(
            readJson(path.resolve(requiredFeatureOption('acceptance-receipt'))),
            {
              release,
              expectedMode: opts['acceptance-mode'],
              runIdentity: requiredFeatureOption('run-identity'),
            },
          );
          if (opts['acceptance-mode'] === 'published') {
            assertAcceptanceReceipt(
              readJson(
                path.resolve(
                  requiredFeatureOption('source-acceptance-receipt'),
                ),
              ),
              {
                release,
                expectedMode: 'source',
                runIdentity: requiredFeatureOption('run-identity'),
              },
            );
          }
          assert(
            binding !== undefined,
            'Renderer receipt requires a release cohort',
          );
          writeRendererFeatureReceipt({
            receiptPath: path.resolve(requiredFeatureOption('feature-receipt')),
            registryUrl: acceptanceRegistryUrl,
            evidenceRoot: logs,
            sourceAcceptanceReceiptPath:
              opts['source-acceptance-receipt'] &&
              path.resolve(requiredFeatureOption('source-acceptance-receipt')),
            rows,
            binding,
            mode: opts['acceptance-mode'],
            runIdentity: requiredFeatureOption('run-identity'),
            acceptanceReceiptPath: path.resolve(
              requiredFeatureOption('acceptance-receipt'),
            ),
            sourceFeatureReceiptPath:
              opts['source-feature-receipt'] &&
              path.resolve(opts['source-feature-receipt']),
          });
        });
    }
    await step(
      'tractor',
      async () => {
        // Accept the pinned Tractor baseline the CI lane checks out (or the
        // explicitly requested revision), not whatever the source checkout
        // happens to have at HEAD.
        assert(nonempty(opts['tractor-source']));
        const source = path.resolve(opts['tractor-source']);
        const revision = nonempty(opts['tractor-revision'])
          ? execFileSync(
              'git',
              [
                '-C',
                source,
                'rev-parse',
                '--verify',
                `${opts['tractor-revision']}^{commit}`,
              ],
              { encoding: 'utf8' },
            ).trim()
          : fs
              .readFileSync(
                path.join(
                  root,
                  'scripts/ultramodern-publish/tractor-baseline-revision',
                ),
                'utf8',
              )
              .trim();
        if (!/^[0-9a-f]{40}$/u.test(revision))
          throw new Error(`Invalid Tractor baseline revision: ${revision}`);
        const clone = path.join(workDir, 'tractor');
        /** @param {...string} args */
        const git = (...args) =>
          execFileSync('git', args, { stdio: ['ignore', 'ignore', 'inherit'] });
        git('clone', '--quiet', '--no-checkout', source, clone);
        git('-C', clone, 'fetch', '--quiet', '--no-tags', source, revision);
        git('-C', clone, 'checkout', '--quiet', '--detach', revision);
        await sh(
          process.execPath,
          [
            path.join(
              root,
              'scripts/ultramodern-production-readiness/run-tractor-downstream-acceptance.mjs',
            ),
            '--mode',
            'source',
            '--manifest',
            release.manifestPath,
            '--store-dir',
            storeDir,
            '--workspace',
            clone,
            '--out',
            path.join(workDir, 'tractor-report.json'),
          ],
          { env, log: 'tractor' },
        );
      },
      Boolean(cohortReady && opts['tractor-source']),
    );
  } finally {
    await stopAll();
    if (nonempty(ownedCohortRoot))
      fs.rmSync(ownedCohortRoot, { recursive: true, force: true });
  }
}

/**
 * Runs only the last step of `accept` over rows another job executed, against
 * the manifest bytes in --cohort-dir rather than anything the rows claim. The
 * evidence must already sit under the recorded evidenceRoot: every digest is
 * verified against the bytes on disk, exactly as it is unsplit.
 */
async function sealRendererFeatures() {
  const release = readReleaseManifest({
    manifestPath: path.resolve(
      requiredFeatureOption('cohort-dir'),
      'manifest.json',
    ),
  });
  const cohort = readCohort(release.manifestPath);
  await step('renderer feature acceptance receipt', () => {
    const executed = readJson(path.resolve(requiredFeatureOption('rows')));
    assert.equal(
      executed.schema,
      rendererFeatureRowsSchema,
      'Unknown renderer feature rows schema',
    );
    assert.equal(executed.schemaVersion, 1, 'Unknown rows schema version');
    assert.equal(
      executed.mode,
      opts['acceptance-mode'],
      'Renderer feature rows ran in another acceptance mode',
    );
    assert.equal(
      executed.runIdentity,
      opts['run-identity'],
      'Renderer feature rows ran in another producer run',
    );
    assert.deepEqual(
      executed.binding,
      rendererFeatureBinding(cohort),
      'Renderer feature rows ran against another cohort',
    );
    // The same gate the executing job passed, re-applied to carried bytes.
    assert.equal(
      executed.registryUrl,
      rendererAcceptanceRegistryUrl(executed.mode, {
        sourceRegistry: { registryUrl: executed.registryUrl },
      }),
      'Renderer feature rows recorded an unusable acceptance registry',
    );
    assert.equal(
      executed.evidenceRoot,
      logs,
      `Restore the renderer feature evidence under ${executed.evidenceRoot}, not ${logs}`,
    );
    assertAcceptanceReceipt(
      readJson(path.resolve(requiredFeatureOption('acceptance-receipt'))),
      {
        release,
        expectedMode: opts['acceptance-mode'],
        runIdentity: requiredFeatureOption('run-identity'),
      },
    );
    writeRendererFeatureReceipt({
      receiptPath: path.resolve(requiredFeatureOption('feature-receipt')),
      registryUrl: executed.registryUrl,
      sourceAcceptanceReceiptPath: undefined,
      sourceFeatureReceiptPath: undefined,
      evidenceRoot: executed.evidenceRoot,
      rows: executed.rows,
      binding: executed.binding,
      mode: executed.mode,
      runIdentity: executed.runIdentity,
      acceptanceReceiptPath: path.resolve(
        requiredFeatureOption('acceptance-receipt'),
      ),
    });
  });
}

async function main() {
  if (nonempty(opts.rows)) await sealRendererFeatures();
  else await accept();
  const failed = results.some(r => r.status === 'FAIL');
  process.stdout.write(
    `\n${table()}\n\nlogs: ${logs}\n${failed ? 'FAILED' : 'PASSED'}\n`,
  );
  return failed ? 1 : 0;
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.once(signal, () => {
    nativeFederationCancellation.abort(
      new Error(`Renderer release received ${signal}`),
    );
    Promise.allSettled(activeNativeFederation)
      .then(stopAll)
      .finally(() => process.exit(130));
  });

process.exitCode = await main();
