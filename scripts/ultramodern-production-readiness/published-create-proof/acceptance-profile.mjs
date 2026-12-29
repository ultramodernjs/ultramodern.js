import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseSync, transformFromAstSync, traverse, types } from '@babel/core';
import { readSmokeContract } from '../browser-smoke/contract.mjs';
import { createSmokeTargets } from '../browser-smoke/targets.mjs';
import {
  assembleOperationalEvidence,
  captureDiagnosticLog,
  captureOperationalBaseline,
  proveOperationalTarget,
} from '../operational-independence.mjs';
import {
  assertApiAcceptance,
  assertBackendAcceptance,
  assertModuleFederationAcceptance,
  assertTopologyAcceptance,
  assertWorkspaceCheckContract,
  readWorkspaceAcceptanceArtifacts,
} from './acceptance-assertions.mjs';
import {
  assertReleaseAcceptanceProfile,
  assertRuntimeAcceptanceDimension,
  createOperationalIndependenceResultDetails,
  createReleaseArtifactBinding,
  operationalIndependenceEvidencePath,
  operationalIndependenceResultId,
  projectRuntimeArtifactBinding,
  runtimeAcceptanceDimensions,
  runtimeAcceptanceInvocation,
  runtimeAcceptancePlatforms,
  runtimeIdentityBinding,
} from './acceptance-contract.mjs';
import {
  assertAcceptanceReceipt,
  bindRuntimeIdentityEvidence,
  bindSupplyChainEvidence,
  createAcceptanceReceipt,
  finalizeAcceptanceReceipt,
  recordAcceptanceResult,
} from './acceptance-receipt.mjs';
import { runBrowserSmoke } from './browser-smoke.mjs';
import {
  browserSmokePlaywrightPackage,
  repoRoot,
  writeJsonFile,
} from './constants.mjs';
import {
  auditDependencyClosure,
  parseYamlFile,
  verifyStrictInstallInputs,
  YAML_INTEGRITY,
  YAML_NAME,
  YAML_VERSION,
} from './dependency-closure-audit.mjs';
import {
  assertGeneratedCohort,
  resolveCreatePackage,
} from './package-cohort.mjs';
import {
  acceptancePackageManagerRoot,
  createAcceptancePackageManagerEnv,
  createAcceptanceWorkspaceEnv,
  roundDurationMs,
  run,
  runAsync,
} from './process.mjs';
import { verifyRegistryCohort } from './registry-cohort.mjs';
import { scaffoldFiles } from './resolution-parity.mjs';
import { addVertical, createWorkspace } from './workspace.mjs';

/**
 * @typedef {import('./process.mjs').EnvOverrides} Env
 * @typedef {{source: {repository: string, commit: string}, manifestSha256: string}} Provenance
 * @typedef {Provenance & {
 *   targetScope: string, release: {version: string}, tools?: {pnpm: string},
 *   packages: readonly {targetName: string, integrity: string}[],
 *   sidecars?: {packages: readonly {name: string, version: string, integrity: string}[]} | null
 * }} Release
 * @typedef {{apps: readonly {id:string,kind:string,config:{source:{siteUrl:{defaultLocalhostPort:number,envFallbackOrder:readonly string[]}}},deploy:{cloudflare:{publicUrlEnv:string}}}[]}} LocalDeployment
 * @typedef {{name?: string, version?: string, integrity?: string}} RegistryTool
 * @typedef {{mode: string, registryUrl: string}} Registry
 * @typedef {Registry & {release: Release & Parameters<typeof createAcceptanceReceipt>[0]['release'] & Parameters<typeof assertGeneratedCohort>[1] & Parameters<typeof verifyRegistryCohort>[0]['release'], outPath: string, options: {
 *   createPackage?: string, selectedProfile: {id: string, verticalCount: number},
 *   verticals: readonly string[], projectName: string, deployCloudflare: boolean
 * }}} Profile
 * @typedef {ReturnType<typeof captureOperationalBaseline>} Baseline
 * @typedef {{applicationSourceRevision: string, baseline: Baseline, packageManagerEnv: Env,
 *   proveOperationalTargetImpl?: typeof proveOperationalTarget}} OperationalInput
 * @typedef {Awaited<ReturnType<typeof proveNodeOperationalIndependence>>} NodeProof
 * @typedef {Awaited<ReturnType<typeof auditDependencyClosure>>} Audit
 * @typedef {ReturnType<typeof createAcceptanceReceipt>} Receipt
 */
const browsersPathKey = 'PLAYWRIGHT_BROWSERS_PATH';
const diagnosticsKey = 'ULTRAMODERN_ERP_DIAGNOSTICS_DIR';
const requiredPnpmCommands = Object.freeze({
  // Resolve the dependency closure into a native lockfile without installing
  // node_modules. `@modern-js/ultramodern-create` intentionally does not
  // install (it tells the user to run pnpm install), so acceptance materializes
  // the lock here —
  // against the controlled release registry — before the dependency audit
  // reads it and before the frozen install re-verifies it.
  lockfileOnly: Object.freeze([
    'install',
    '--lockfile-only',
    '--ignore-scripts',
  ]),
  install: Object.freeze(['install', '--frozen-lockfile']),
  check: Object.freeze(['check']),
  build: Object.freeze(['build']),
  cloudflareBuild: Object.freeze(['cloudflare:build']),
});

/**
 * @param {Pick<Release, 'packages'|'sidecars'> & {source:{commit:string}}} release
 */
function createRuntimeArtifactBinding(release) {
  return projectRuntimeArtifactBinding(createReleaseArtifactBinding(release));
}

const operationalIndependenceChangedPaths = Object.freeze([
  'verticals/inventory/api/index.ts',
  'verticals/inventory/locales/en/inventory.json',
]);
const operationalIndependenceUiValue =
  'C1 operational independence: inventory UI and localization moved together.';
const operationalIndependenceApiValue =
  'Inventory C1 operational proof response';
const operationalIndependenceIds = Object.freeze({
  shell: 'shell-super-app',
  changed: 'inventory',
  sibling: 'finance',
});
const forbiddenDefaultOffRscDependencies = Object.freeze([
  'react-server-dom-rspack',
  'rsbuild-plugin-rsc',
]);

// This validates a diagnostic replay, never publication or receipt authority.
/**
 * @param {{
 *   artifact: {id: number, expired: boolean, name: string, workflow_run: {
 *     id: number, repository_id: number, head_repository_id: number, head_branch: string, head_sha: string}},
 *   run: {id: number, run_attempt: number, path: string, event: string, head_branch: string,
 *     head_sha: string, status: string, repository: {id: number, full_name: string}, head_repository: {full_name: string}},
 *   repository: string, runId: string | number, attempt: string | number, artifactId: string | number,
 *   release: Provenance, toolsCommit: string
 * }} input
 */
function diagnosticProducer({
  artifact,
  run,
  repository,
  runId,
  attempt,
  artifactId,
  release,
  toolsCommit,
}) {
  for (const value of [runId, attempt, artifactId])
    if (!/^[1-9][0-9]*$/u.test(String(value)))
      throw new Error(
        'Diagnostic producer identifiers must be positive integers',
      );
  if (
    String(artifact.id) !== String(artifactId) ||
    artifact.expired !== false ||
    artifact.name !==
      `bleedingdev-release-bundle-run-${runId}-attempt-${attempt}` ||
    String(artifact.workflow_run?.id) !== String(runId) ||
    String(run.id) !== String(runId) ||
    run.run_attempt !== Number(attempt) ||
    run.path !== '.github/workflows/publish-bleedingdev.yml' ||
    run.event !== 'workflow_dispatch' ||
    run.head_branch !== 'main-ultramodern' ||
    run.status !== 'completed' ||
    run.repository?.full_name !== repository ||
    run.head_repository?.full_name !== repository ||
    artifact.workflow_run?.repository_id !== run.repository?.id ||
    artifact.workflow_run?.head_repository_id !== run.repository?.id ||
    artifact.workflow_run?.head_branch !== run.head_branch ||
    artifact.workflow_run?.head_sha !== run.head_sha ||
    release.source.repository !== repository ||
    release.source.commit !== run.head_sha ||
    !/^[a-f0-9]{40}$/u.test(toolsCommit)
  )
    throw new Error('Diagnostic bundle does not match its original producer');
  return {
    kind: 'erp-diagnostic-replay',
    producerRunId: String(runId),
    producerAttempt: String(attempt),
    artifactId: String(artifactId),
    sourceCommit: run.head_sha,
    toolsCommit,
    manifestSha256: release.manifestSha256,
    runIdentity: `github:${repository}:run:${runId}:attempt:${attempt}`,
  };
}

/**
 * @param {string} projectDir
 * @param {Env} env
 */
function installDiagnosticObserver(projectDir, env, runImpl = run) {
  if ((process.env[diagnosticsKey] ?? '') === '') return;
  const filename = path.join(
    projectDir,
    'verticals/inventory/src/modern.runtime.ts',
  );
  const source = fs.readFileSync(filename, 'utf8');
  const ast = parseSync(source, {
    babelrc: false,
    configFile: false,
    filename,
    parserOpts: { plugins: ['typescript'] },
  });
  if (ast === null)
    throw new Error('Diagnostic runtime config could not be parsed');
  let inserted = 0;
  traverse(ast, {
    CallExpression(call) {
      if (
        !types.isIdentifier(call.node.callee, { name: 'defineRuntimeConfig' })
      )
        return;
      const config = call.node.arguments[0];
      if (!types.isObjectExpression(config))
        throw new Error('Diagnostic fixture runtime config must be an object');
      if (
        config.properties.some(property =>
          isNamedObjectProperty(property, 'plugins'),
        )
      )
        throw new Error(
          'Diagnostic inventory fixture unexpectedly declares plugins',
        );
      config.properties.push(
        types.objectProperty(
          types.identifier('plugins'),
          types.arrayExpression([types.identifier('erpDiagnosticObserver')]),
        ),
      );
      inserted += 1;
    },
  });
  if (inserted !== 1)
    throw new Error('Diagnostic fixture requires one runtime config');
  ast.program.body.unshift(
    types.importDeclaration(
      [types.importDefaultSpecifier(types.identifier('erpDiagnosticObserver'))],
      types.stringLiteral('./erp-render-diagnostics'),
    ),
  );
  const result = transformFromAstSync(ast, source, {
    babelrc: false,
    configFile: false,
    filename,
    generatorOpts: { retainLines: true },
  });
  if (typeof result?.code !== 'string')
    throw new Error('Diagnostic fixture runtime transform failed');
  fs.writeFileSync(filename, result.code);
  const observer = path.join(
    path.dirname(filename),
    'erp-render-diagnostics.ts',
  );
  fs.writeFileSync(observer, diagnosticObserverSource());
  runImpl('pnpm', ['exec', 'oxfmt', '--threads=1', filename, observer], {
    cwd: projectDir,
    env,
  });
}

/**
 * @param {string} projectDir
 * @param {string} diagnosticDir
 */
function captureFailedCloudflareModules(projectDir, diagnosticDir) {
  /** @param {string} source @param {string} destination */
  const copyModules = (source, destination) => {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const from = path.join(source, entry.name);
      const to = path.join(destination, entry.name);
      if (entry.isDirectory()) copyModules(from, to);
      else if (entry.isFile() && /\.[cm]?js(?:\.map)?$/u.test(entry.name)) {
        fs.mkdirSync(destination, { recursive: true });
        fs.copyFileSync(from, to);
      }
    }
  };
  for (const { kind, id } of [
    { kind: 'apps', id: operationalIndependenceIds.shell },
    { kind: 'verticals', id: operationalIndependenceIds.changed },
  ]) {
    const source = path.join(projectDir, kind, id, '.output');
    // A failed command can leave untouched Node output behind.
    if (!fs.existsSync(path.join(source, 'wrangler.json'))) continue;
    if (!fs.lstatSync(source).isDirectory()) continue;
    copyModules(
      source,
      path.join(diagnosticDir, 'cloudflare-build-failed', id, 'output'),
    );
  }
}

function diagnosticObserverSource() {
  return String.raw`import type { RuntimePlugin, getMonitors } from '@modern-js/runtime';
import type { ReactElement } from 'react';
import { createElement, Fragment } from 'react';
import { getRouterRuntimeState, getRouterServerSnapshot } from '@modern-js/runtime-extensions/router-state';

const clean = (value: string, limit: number) => value
  .replaceAll(/\bhttps?:\/\/\S+/giu, '[URL omitted]')
  .replaceAll(/"(?<key>[^"\n]*(?:token|secret|password|authorization|cookie)[^"\n]*)"\s*:\s*"(?:\\.|[^"\\])*"/giu, '"$<key>":"[REDACTED]"')
  .replaceAll(/\b(?:cookie|set-cookie)\s*:[^\n]*/giu, 'Cookie: [REDACTED]')
  .replaceAll(/\b(?<prefix>authorization\s*:\s*(?:bearer\s+)?)[^\s,\n]+/giu, '$<prefix>[REDACTED]')
  .replaceAll(/\b(?<key>[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTHORIZATION|COOKIE)[A-Z0-9_]*)\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,\n]+)/giu, '$<key>=[REDACTED]')
  .slice(0, limit);
const report = (
  monitors: Pick<ReturnType<typeof getMonitors>, 'error'>,
  event: string,
  value: Record<string, unknown>,
) => monitors.error('[erp-render-diagnostic]', JSON.stringify({ event, ...value }));
const sentinel = 'data-erp-react-probe="root"';
const buildMarker = 'data-build-marker=';
const hero = '<h1';
const boundary = 'data-modern-distributed-ssr-boundary=';
const overlap = Math.max(sentinel.length, buildMarker.length, hero.length, boundary.length) - 1;
const markers = (html: string) => ({
  hasSentinel: html.includes(sentinel),
  hasMarker: html.includes(buildMarker),
  hasHero: html.includes(hero),
  hasBoundary: html.includes(boundary),
});
const erpDiagnosticObserver: RuntimePlugin = {
  name: 'erp-diagnostic-observer',
  setup(api) {
    const observe = (
      render: Parameters<Parameters<typeof api.extendStringSSRCollectors>[0]>[0]['render'],
    ): ReturnType<Parameters<typeof api.extendStreamSSR>[0]> => {
      const snapshot = getRouterServerSnapshot(render.runtimeContext);
      const state = getRouterRuntimeState(render.runtimeContext);
      const { resource } = render;
      const template = resource !== undefined && 'htmlTemplate' in resource && typeof resource.htmlTemplate === 'string'
        ? resource.htmlTemplate : '';
      report(render.monitors, 'prepared', {
        mode: render.mode, routerPresent: state?.instance !== undefined,
        matchedRouteIds: snapshot?.matchedRouteIds, statusCode: snapshot?.statusCode,
        errorRouteIds: Object.keys(snapshot?.errors ?? {}),
        templateHasPlaceholder: template.includes('<!--<?- html ?>-->'),
      });
      return {
        completedBody(html, info) {
          report(render.monitors, 'body', { phase: info.phase, length: html.length, ...markers(html) });
          return html;
        },
        onTerminal(terminal) {
          report(render.monitors, 'terminal', {
            status: terminal.status,
            ...('error' in terminal && terminal.error instanceof Error
              ? { error: clean(terminal.error.stack ?? terminal.error.message, 4096) } : {}),
          });
        },
      };
    };
    api.extendStringSSRCollectors(({ render }) => ({
      ...observe(render),
      effect() { report(render.monitors, 'effect', { mode: render.mode }); },
    }));
    api.extendStreamSSR(render => {
      const observer = observe(render);
      let rootEntered = false;
      let bytes = 0;
      let tail = '';
      const seen = markers('');
      const decoder = new TextDecoder();
      const scan = (chunk: Uint8Array) => {
        bytes += chunk.byteLength;
        const window = tail + decoder.decode(chunk, { stream: true });
        const found = markers(window);
        seen.hasSentinel ||= found.hasSentinel;
        seen.hasMarker ||= found.hasMarker;
        seen.hasHero ||= found.hasHero;
        seen.hasBoundary ||= found.hasBoundary;
        tail = window.slice(-overlap);
      };
      const complete = () =>
        report(render.monitors, 'fizz', { bytes, rootEntered, ...seen });
      function DiagnosticRoot({ root }: { root: ReactElement }) {
        rootEntered = true;
        return createElement(
          Fragment,
          null,
          createElement('span', { hidden: true, 'data-erp-react-probe': 'root' }),
          root,
        );
      }
      const rootObserver: ReturnType<Parameters<typeof api.extendStreamSSR>[0]> = {
        ...observer,
        modifyRootElement(root) {
          report(render.monitors, 'root', { elementType: typeof root.type });
          return createElement(DiagnosticRoot, { root });
        },
        // Node feeds Fizz into render-phase transforms before body transforms
        // strip the renderer marker and completedBody observes the shell.
        streamPhase: 'render',
      };
      const transformer = {
        transform(
          chunk: Uint8Array,
          controller: Pick<TransformStreamDefaultController<Uint8Array>, 'enqueue'>,
        ) {
          scan(chunk);
          controller.enqueue(chunk);
        },
        flush() { complete(); },
      };
      if (render.platform === 'web') {
        return {
          ...rootObserver,
          processReadableStream(source) {
            return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(transformer));
          },
        };
      }
      // Do not put Node builtins into the shared browser/Worker module graph.
      const { Duplex } = globalThis.process.getBuiltinModule('node:stream');
      const { TransformStream: NodeTransformStream } = globalThis.process.getBuiltinModule('node:stream/web');
      return {
        ...rootObserver,
        processStream(source) {
          return source.pipe(Duplex.fromWeb(new NodeTransformStream<Uint8Array, Uint8Array>(transformer)));
        },
      };
    });
  },
};

export default erpDiagnosticObserver;
`;
}

/**
 * @param {string} projectDir
 * @param {readonly {name: string}[]} closureIdentities
 */
function assertDefaultOffRscInstall(projectDir, closureIdentities) {
  const forbiddenDependencies = forbiddenDefaultOffRscDependencies.filter(
    packageName =>
      closureIdentities.some(identity => identity.name === packageName),
  );
  if (forbiddenDependencies.length > 0) {
    throw new Error(
      `Default-off clean-room install contains forbidden RSC dependencies: ${forbiddenDependencies.join(', ')}`,
    );
  }

  const appsRoot = path.join(projectDir, 'apps');
  const appManifestPaths = fs
    .readdirSync(appsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(appsRoot, entry.name, 'package.json'))
    .filter(file => fs.existsSync(file))
    .sort();
  const [appManifestPath] = appManifestPaths;
  if (appManifestPath === undefined) {
    throw new Error('Default-off clean-room install has no generated app');
  }
  const appManifest = JSON.parse(fs.readFileSync(appManifestPath, 'utf8'));
  const runtimeEntry =
    createRequire(appManifestPath).resolve('@modern-js/runtime');
  const renderClient = createRequire(runtimeEntry).resolve(
    '@modern-js/render/client',
  );
  try {
    createRequire(renderClient).resolve(
      'react-server-dom-rspack/client.browser',
    );
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'MODULE_NOT_FOUND'
    ) {
      return {
        appPackage: appManifest.name,
        forbiddenDependencyCount: 0,
        renderClient,
      };
    }
    throw error;
  }
  throw new Error(
    'Default-off clean-room install must not resolve react-server-dom-rspack/client.browser from @modern-js/render/client.',
  );
}

/**
 * @param {string} workDir
 */
function startOwnedWorkDirGuardian(workDir) {
  const guardian = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./owned-workdir-guardian.mjs', import.meta.url)),
      String(process.pid),
      workDir,
    ],
    { detached: true, stdio: 'ignore' },
  );
  guardian.unref();
}

// Single acceptance runtime-context owner. Every value a clean-room
// subprocess needs to be hermetic — the exact pnpm executable, the PATH that
// binds it, the registry, the npm/pnpm stores, the XDG cache, and
// PLAYWRIGHT_BROWSERS_PATH — is derived here and nowhere else, so ERP and
// Tractor cannot drift apart. Callers layer only their own policy on top.
const acceptancePlaywrightInstallArgs = Object.freeze([
  // Dependency-resolved: `pnpm exec` runs the playwright binary the frozen
  // downstream graph already resolved, so no acceptance surface pins a
  // playwright version of its own.
  'exec',
  'playwright',
  'install',
  '--with-deps',
  'chromium',
]);
const acceptanceBrowserIsolations = Object.freeze(['inherited', 'isolated']);

/**
 * @param {string} workDir
 */
function acceptancePlaywrightBrowsersPath(workDir) {
  return path.join(
    acceptancePackageManagerRoot(workDir),
    'xdg',
    'ms-playwright',
  );
}

// Playwright's default browser registry is per-platform, and only the Linux
// one is derived from XDG_CACHE_HOME:
//   * linux — $XDG_CACHE_HOME/ms-playwright
//   * darwin — ~/Library/Caches/ms-playwright
//   * win32 — %LOCALAPPDATA%\ms-playwright
// This runtime context always redirects XDG_CACHE_HOME into the disposable
// package-manager root, so on Linux an absent PLAYWRIGHT_BROWSERS_PATH is not
// the runner's registry at all — it silently becomes an empty directory inside
// the work dir. On darwin and win32 the redirect cannot move that default, so
// the pre-redirection registry is derivable and inheriting it is exactly what
// the caller asked for.
const playwrightRegistryCacheHome = Object.freeze({
  /** @param {{homedir: string}} input */
  darwin: ({ homedir }) => path.join(homedir, 'Library', 'Caches'),
  /** @param {{environment: Env, homedir: string}} input */
  win32: ({ environment: { LOCALAPPDATA }, homedir }) =>
    typeof LOCALAPPDATA === 'string' && path.isAbsolute(LOCALAPPDATA)
      ? LOCALAPPDATA
      : path.join(homedir, 'AppData', 'Local'),
});

// `inherited` browsers only mean anything if this returns the registry the
// browsers actually live in. An explicit PLAYWRIGHT_BROWSERS_PATH always wins
// and must be absolute; otherwise the platform default is derived where the
// XDG redirect cannot reach it, and fails closed everywhere it can — naming
// both ways out rather than guessing a pre-redirection default.
/**
 * @param {string | undefined} browsersPath
 */
function inheritedPlaywrightBrowsersPath(
  browsersPath,
  {
    environment = process.env,
    homedir = os.homedir(),
    platform = process.platform,
  } = {},
) {
  if (typeof browsersPath === 'string' && path.isAbsolute(browsersPath)) {
    return browsersPath;
  }
  const cacheHome =
    platform === 'darwin' || platform === 'win32'
      ? playwrightRegistryCacheHome[platform]
      : undefined;
  if (browsersPath === undefined && cacheHome !== undefined) {
    const derived = path.join(
      cacheHome({ environment, homedir }),
      'ms-playwright',
    );
    if (path.isAbsolute(derived)) {
      return derived;
    }
  }
  const reason =
    browsersPath !== undefined
      ? `A stated inherited browsers path must be absolute.`
      : platform === 'linux'
        ? `This runtime context redirects XDG_CACHE_HOME into the disposable package-manager root, and Playwright derives its default browser directory on linux from that cache home, so an unset value resolves inside the work dir instead of the runner's registry.`
        : `Playwright's default browser registry on ${String(platform)} could not be derived from this environment.`;
  throw new Error(
    `Inherited acceptance browsers require an absolute PLAYWRIGHT_BROWSERS_PATH in the injected environment, found ${String(browsersPath)}. ${reason} Provision the browsers with PLAYWRIGHT_BROWSERS_PATH set (as the acceptance jobs do) or ask for browsers: 'isolated'.`,
  );
}

// Opt-in build parallelism for larger self-hosted runners. Unset (the
// default) returns packageManagerEnv unchanged, so hosted-runner behavior is
// byte-identical. Only the two workspace build invocations honor the knob;
// installs and registry traffic keep the reviewed concurrency profile.
/**
 * @param {Env} packageManagerEnv
 */
function createAcceptanceBuildEnv(packageManagerEnv, env = process.env) {
  const { BLEEDINGDEV_ACCEPT_BUILD_CONCURRENCY: raw } = env;
  if (raw === undefined || raw === '') {
    return packageManagerEnv;
  }
  if (!/^[1-9][0-9]*$/u.test(raw)) {
    throw new Error(
      `BLEEDINGDEV_ACCEPT_BUILD_CONCURRENCY must be a positive integer, found: ${raw}`,
    );
  }
  return {
    ...packageManagerEnv,
    pnpm_config_workspace_concurrency: raw,
  };
}

/**
 * @param {LocalDeployment} contract
 * @param {Env} packageManagerEnv
 */
function createAcceptanceDeploymentEnv(contract, packageManagerEnv) {
  const env = { ...packageManagerEnv };
  const { targets } = createSmokeTargets(contract, {
    env: { ...process.env, ...env },
    mode: 'local',
  });
  // These are explicit addresses of the proof deployment. Production builds
  // must not depend on the development-only implicit localhost fallback.
  for (const target of targets) {
    if (typeof target.publicUrlEnv === 'string' && target.publicUrlEnv !== '') {
      env[target.publicUrlEnv] = target.baseUrl;
    }
    if (typeof target.portEnv === 'string' && target.portEnv !== '') {
      env[target.portEnv] = String(target.port);
    }
  }
  return env;
}

/**
 * @param {LocalDeployment} contract
 */
async function reserveAcceptanceSmokePorts(contract) {
  const { targets } = createSmokeTargets(contract, { env: {}, mode: 'local' });
  /** @type {net.Server[]} */
  const servers = [];
  /** @type {Record<string, string>} */
  const portEnv = {};
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await Promise.all(
      servers.map(
        server =>
          new Promise((resolve, reject) => {
            server.close(error =>
              error !== undefined ? reject(error) : resolve(undefined),
            );
          }),
      ),
    );
  };
  try {
    for (const target of targets) {
      if (
        typeof target.portEnv !== 'string' ||
        target.portEnv === '' ||
        target.portEnv in portEnv
      ) {
        throw new Error(
          `${target.app.id} requires a unique local smoke port environment name`,
        );
      }
      const server = net.createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(undefined));
      });
      servers.push(server);
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Expected a TCP smoke port');
      portEnv[target.portEnv] = String(address.port);
    }
    return { portEnv, release };
  } catch (error) {
    await release();
    throw error;
  }
}

/**
 * @template T
 * @param {() => T} action
 */
async function withDuration(action) {
  const startedAt = performance.now();
  const details = await action();
  return {
    ...details,
    durationMs: roundDurationMs(performance.now() - startedAt),
  };
}

/**
 * @param {RegistryTool | undefined} registryTool
 */
function normalizedRegistryTool(registryTool) {
  return {
    name: registryTool?.name ?? 'npm-registry',
    version: registryTool?.version ?? null,
    integrity: registryTool?.integrity ?? null,
  };
}

/**
 * @param {typeof run} runImpl
 * @param {RegistryTool | undefined} registryTool
 */
function runtimeVersions(runImpl, registryTool) {
  return {
    node: process.version,
    npm: runImpl('npm', ['--version'], { stdio: 'pipe' }),
    pnpm: runImpl('pnpm', ['--version'], { stdio: 'pipe' }),
    playwright: browserSmokePlaywrightPackage,
    platform: process.platform,
    arch: process.arch,
    registry: normalizedRegistryTool(registryTool),
    yaml: {
      name: YAML_NAME,
      version: YAML_VERSION,
      integrity: YAML_INTEGRITY,
    },
  };
}

/**
 * @param {typeof run} runImpl
 * @param {string} expectedVersion
 */
function resolveExactPnpmExecutable(
  runImpl,
  expectedVersion,
  environment = process.env,
  verificationCwd = repoRoot,
) {
  if (
    typeof expectedVersion !== 'string' ||
    !/^[1-9]\d*\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u.test(expectedVersion)
  ) {
    throw new Error(
      `Release manifest must bind an exact pnpm version, found ${String(expectedVersion)}`,
    );
  }
  const discoveryScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    const names = process.platform === 'win32'
      ? ['pnpm.cmd', 'pnpm.exe', 'pnpm']
      : ['pnpm'];
    for (const directory of (process.env.PATH || '').split(path.delimiter)) {
      for (const name of names) {
        const candidate = path.resolve(directory, name);
        try {
          fs.accessSync(
            candidate,
            process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK,
          );
          if (fs.statSync(candidate).isFile()) {
            process.stdout.write(candidate);
            process.exit(0);
          }
        } catch {}
      }
    }
    throw new Error('pnpm executable is absent from the exact pnpm exec PATH');
  `;
  const names =
    process.platform === 'win32' ? ['pnpm.cmd', 'pnpm.exe', 'pnpm'] : ['pnpm'];
  const candidates = [];
  const { ULTRAMODERN_PNPM_EXECUTABLE: provisionedExecutable, PATH } =
    environment;
  if (provisionedExecutable !== undefined) {
    if (
      typeof provisionedExecutable !== 'string' ||
      !path.isAbsolute(provisionedExecutable)
    ) {
      throw new Error(
        `Provisioned acceptance pnpm executable must be absolute: ${String(provisionedExecutable)}`,
      );
    }
    candidates.push(provisionedExecutable);
  } else {
    try {
      const nestedExecutable = runImpl(
        'pnpm',
        ['exec', 'node', '-e', discoveryScript],
        {
          cwd: repoRoot,
          // Discovery reads the PATH of the environment this resolution was
          // handed, exactly like the parent-PATH scan below and exactly like
          // the child PATH built from the executable it returns. Falling back
          // to the ambient parent PATH here would let a candidate be
          // discovered from an environment the child never gets.
          env: { PATH },
          stdio: 'pipe',
        },
      );
      if (path.isAbsolute(nestedExecutable)) {
        candidates.push(nestedExecutable);
      }
    } catch {
      // mise can execute pnpm without exposing its shim in `pnpm exec` PATH.
      // Parent PATH discovery below covers that installation shape.
    }
  }
  for (const directory of (PATH ?? '').split(path.delimiter)) {
    for (const name of names) {
      const candidate = path.resolve(directory, name);
      try {
        fs.accessSync(
          candidate,
          process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK,
        );
        if (fs.statSync(candidate).isFile()) {
          candidates.push(candidate);
        }
      } catch {
        // Continue exactly as executable lookup would for a missing PATH entry.
      }
    }
  }
  const observedVersions = new Set();
  for (const executable of new Set(candidates)) {
    let actualVersion;
    try {
      actualVersion = runImpl(executable, ['--version'], {
        cwd: verificationCwd,
        stdio: 'pipe',
      });
    } catch {
      continue;
    }
    if (actualVersion === expectedVersion) {
      return executable;
    }
    observedVersions.add(actualVersion);
  }
  if (observedVersions.size > 0) {
    throw new Error(
      `Exact pnpm discovery resolved ${[...observedVersions].join(', ')}, expected ${expectedVersion}`,
    );
  }
  if (candidates.length === 0) {
    throw new Error(
      'pnpm executable is absent from the acceptance parent PATH',
    );
  }
  throw new Error(
    `No executable pnpm candidate could be verified as ${expectedVersion}`,
  );
}

// The one constructor for an acceptance runtime context. `isolated` browsers
// keep chromium inside the disposable package-manager root (Tractor, which
// installs it from the downstream frozen graph); `inherited` reuses the
// browsers the operational provisioning step already placed on the runner
// (ERP), taking the stated path when there is one and otherwise the platform
// default the XDG redirect cannot move. Either way the value is decided here
// and carried only by `env`, so the install path and the launch path cannot
// disagree: both read PLAYWRIGHT_BROWSERS_PATH out of this one environment,
// which always defines it.
/**
 * @param {{browsers?: string, environment?: NodeJS.ProcessEnv, expectedPnpmVersion: string, registryEnv?: Env,
 * storeDir?: string | undefined, resolveExactPnpmExecutableImpl?: typeof resolveExactPnpmExecutable,
 * runImpl?: typeof run, verificationCwd?: string, workDir: string}} input
 */
function createAcceptanceRuntimeContext({
  browsers = 'inherited',
  environment = process.env,
  expectedPnpmVersion,
  registryEnv = {},
  storeDir,
  resolveExactPnpmExecutableImpl = resolveExactPnpmExecutable,
  runImpl = run,
  verificationCwd,
  workDir,
}) {
  if (typeof workDir !== 'string' || !path.isAbsolute(workDir)) {
    throw new Error(
      `Acceptance runtime context requires an absolute work directory: ${String(workDir)}`,
    );
  }
  if (!acceptanceBrowserIsolations.includes(browsers)) {
    throw new Error(
      `Acceptance browser isolation must be ${acceptanceBrowserIsolations.join(' or ')}, found ${String(browsers)}`,
    );
  }
  // Decided before anything is spawned: an inherited path that cannot be
  // stated or derived is a caller mistake, not a runtime failure to discover
  // halfway through.
  const playwrightBrowsersPath =
    browsers === 'isolated'
      ? acceptancePlaywrightBrowsersPath(workDir)
      : inheritedPlaywrightBrowsersPath(environment[browsersPathKey], {
          environment,
        });
  const pnpmExecutable = resolveExactPnpmExecutableImpl(
    runImpl,
    expectedPnpmVersion,
    environment,
    verificationCwd ?? workDir,
  );
  /** @type {Env} */
  const env = createAcceptancePackageManagerEnv(
    workDir,
    registryEnv,
    pnpmExecutable,
    environment,
    { storeDir },
  );
  env[browsersPathKey] = playwrightBrowsersPath;
  // Only what a clean room actually consumes: the child environment and the
  // absolute pnpm the Tractor bootstrap invokes directly. Everything else the
  // owner decides is observable through `env`.
  return { env, pnpmExecutable };
}

// In-process Playwright reads PLAYWRIGHT_BROWSERS_PATH from the real process
// environment, not from a subprocess env object, so the runtime context is
// applied around the launch and the parent process value restored afterwards
// — including when the launch throws.
/**
 * @template T
 * @param {string | undefined} browsersPath
 * @param {() => T} action
 */
async function withAcceptancePlaywrightBrowsersPath(browsersPath, action) {
  const previousBrowsersPath = process.env[browsersPathKey];
  try {
    if (browsersPath === undefined) {
      delete process.env[browsersPathKey];
    } else {
      process.env[browsersPathKey] = browsersPath;
    }
    return await action();
  } finally {
    if (previousBrowsersPath === undefined) {
      delete process.env[browsersPathKey];
    } else {
      process.env[browsersPathKey] = previousBrowsersPath;
    }
  }
}

/**
 * @param {Registry} input
 */
function registryReceiptMetadata({ mode, registryUrl }) {
  return {
    url: registryUrl,
    resolution: 'package-manager-registry',
    cohortPackages: 'registry-only-exact-name-and-version',
    externalDependencies:
      mode === 'source' ? 'explicit-npmjs-direct' : 'selected-registry',
  };
}

// With the source lane's scoped .npmrc (only @<targetScope> routed
// to the ephemeral registry, everything else direct npmjs), pnpm derives the
// cohort tarball URLs from the scope mapping and therefore omits
// resolution.tarball for cohort entries — an explicit tarball only appears for
// packages served from somewhere other than their configured registry. The
// proof is: every cohort entry is pinned to the exact release revision (which
// exists only on the ephemeral registry before publish) with a pinned
// integrity hash, any explicit cohort tarball is on the release registry
// origin. Only source mode forbids external tarballs from that isolated
// origin; the published registry legitimately serves external packages too.
/**
 * @param {string} projectDir
 * @param {Release} release
 * @param {string} registryUrl
 */
function assertCohortResolutionProvenance(
  projectDir,
  release,
  registryUrl,
  mode = 'source',
  parseYamlFileImpl = parseYamlFile,
) {
  if (!['source', 'published'].includes(mode)) {
    throw new Error(`Unknown acceptance mode: ${mode}`);
  }
  const lockPath = path.join(projectDir, 'pnpm-lock.yaml');
  const lock = parseYamlFileImpl(lockPath);
  const lockPackages =
    lock !== null && typeof lock === 'object' ? lock.packages : undefined;
  if (lockPackages === null || typeof lockPackages !== 'object') {
    throw new Error(
      `Cohort resolution proof requires a packages section in ${lockPath}`,
    );
  }
  const registryOrigin = new URL(registryUrl).origin;
  const cohortScopePrefix = `@${release.targetScope}/`;
  const releaseVersion = release.release?.version;
  if (typeof releaseVersion !== 'string' || releaseVersion.length === 0) {
    throw new Error(
      'Cohort resolution proof requires the strict release manifest version',
    );
  }
  const cohortByName = new Map(
    (release.packages ?? []).map(item => [item.targetName, item]),
  );
  const sidecarsByName = new Map(
    (release.sidecars?.packages ?? []).map(item => [item.name, item]),
  );
  let cohortPackageCount = 0;
  for (const [packageKey, record] of Object.entries(lockPackages)) {
    const tarball = record?.resolution?.tarball;
    if (packageKey.startsWith(cohortScopePrefix)) {
      const peerSuffixStart = packageKey.indexOf('(');
      const bareKey =
        peerSuffixStart === -1
          ? packageKey
          : packageKey.slice(0, peerSuffixStart);
      const separator = bareKey.lastIndexOf('@');
      const packageName = bareKey.slice(0, separator);
      const lockedVersion = bareKey.slice(separator + 1);
      const cohort = cohortByName.get(packageName);
      const sidecar = sidecarsByName.get(packageName);
      const manifest = cohort ?? sidecar;
      if (manifest === undefined) {
        throw new Error(
          `Scoped release package ${packageKey} is outside the authenticated cohort and sidecars`,
        );
      }
      const expectedVersion =
        'targetName' in manifest ? releaseVersion : manifest.version;
      if (lockedVersion !== expectedVersion) {
        throw new Error(
          `${cohort !== undefined ? 'Cohort' : 'Sidecar'} package ${packageKey} locked version ${lockedVersion} is not the release revision ${expectedVersion}`,
        );
      }
      const integrity = record?.resolution?.integrity;
      if (
        typeof integrity !== 'string' ||
        integrity.length === 0 ||
        integrity !== manifest.integrity
      ) {
        throw new Error(
          `Release package ${packageKey} resolution integrity differs from its authenticated manifest`,
        );
      }
      if (typeof tarball === 'string' && tarball.length > 0) {
        const tarballOrigin = new URL(tarball).origin;
        if (tarballOrigin !== registryOrigin) {
          throw new Error(
            `Cohort package ${packageKey} tarball origin ${tarballOrigin} is not the release registry ${registryOrigin}`,
          );
        }
      }
      if (cohort !== undefined) cohortPackageCount += 1;
    } else if (
      mode === 'source' &&
      typeof tarball === 'string' &&
      tarball.length > 0
    ) {
      if (new URL(tarball).origin === registryOrigin) {
        throw new Error(
          `Non-cohort package ${packageKey} was served by the ephemeral release registry: ${tarball}`,
        );
      }
    }
  }
  if (cohortPackageCount === 0) {
    throw new Error(
      `Cohort resolution proof found no ${cohortScopePrefix}* packages in ${lockPath}`,
    );
  }
  return { cohortPackageCount, registryOrigin };
}

/**
 * @param {string} projectDir
 * @param {Env} env
 */
function configureAcceptanceWorkspaceGit(projectDir, env, runImpl = run) {
  /** @param {string[]} args */
  const git = args =>
    runImpl('git', args, { cwd: projectDir, env, stdio: 'pipe' });
  const workspaceRoot = fs.realpathSync(projectDir);
  const gitRoot = fs.realpathSync(git(['rev-parse', '--show-toplevel']));
  if (gitRoot !== workspaceRoot) {
    throw new Error(
      `Generated acceptance workspace must be its own Git root: ${workspaceRoot} belongs to ${gitRoot}. Use a work directory outside an existing repository.`,
    );
  }
  git(['config', 'user.name', 'UltraModern Acceptance']);
  git(['config', 'user.email', 'acceptance@ultramodern.local']);
  git([
    'remote',
    'add',
    'origin',
    'https://github.com/ultramodern-ci/acceptance-superapp.git',
  ]);
}

/**
 * @param {string} projectDir
 * @param {Env} env
 */
function snapshotAcceptanceWorkspaceSource(projectDir, env, runImpl = run) {
  /** @param {string[]} args @param {import('node:child_process').StdioOptions} [stdio] */
  const git = (args, stdio = 'pipe') =>
    runImpl('git', args, { cwd: projectDir, env, stdio });

  git(['add', '-A'], 'inherit');
  const pending = git(['status', '--porcelain=v1', '--untracked-files=all']);
  if (pending !== '') {
    git(
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=UltraModern Acceptance',
        '-c',
        'user.email=acceptance@ultramodern.local',
        'commit',
        '-m',
        'test: snapshot generated ERP-10 application source',
      ],
      'inherit',
    );
  }

  const dirty = git(['status', '--porcelain=v1', '--untracked-files=all']);
  if (dirty !== '') {
    throw new Error(
      `Generated acceptance application source is dirty after snapshot commit: ${dirty}`,
    );
  }
  const revision = git(['rev-parse', 'HEAD']).toLowerCase();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision)) {
    throw new Error(
      `Generated acceptance application source revision is invalid: ${revision}`,
    );
  }
  return revision;
}

/**
 * @param {types.Node} property
 * @param {string} name
 */
function isNamedObjectProperty(property, name) {
  return (
    types.isObjectProperty(property) &&
    !property.computed &&
    (types.isIdentifier(property.key, { name }) ||
      types.isStringLiteral(property.key, { value: name }))
  );
}

/**
 * @param {string} apiPath
 * @param {string} title
 */
function setGeneratedInventoryApiTitle(apiPath, title) {
  const source = fs.readFileSync(apiPath, 'utf8');
  const ast = parseSync(source, {
    babelrc: false,
    configFile: false,
    filename: apiPath,
    parserOpts: {
      plugins: ['typescript'],
      sourceType: 'module',
    },
  });
  if (ast === null) {
    throw new Error('Inventory Effect API could not be parsed');
  }

  /** @type {types.ObjectProperty[]} */
  const titleProperties = [];
  traverse(ast, {
    ObjectExpression(objectPath) {
      const idProperty = objectPath.node.properties.find(property =>
        isNamedObjectProperty(property, 'id'),
      );
      if (
        !types.isObjectProperty(idProperty) ||
        !types.isStringLiteral(idProperty.value, {
          value: 'starter-inventory',
        })
      ) {
        return;
      }

      const titleProperty = objectPath.node.properties.find(property =>
        isNamedObjectProperty(property, 'title'),
      );
      if (
        !types.isObjectProperty(titleProperty) ||
        !types.isStringLiteral(titleProperty.value)
      ) {
        throw new Error(
          'Generated inventory API starter item must have one static title',
        );
      }
      titleProperties.push(titleProperty);
    },
  });
  const [titleProperty] = titleProperties;
  if (titleProperty === undefined || titleProperties.length !== 1) {
    throw new Error(
      `Generated inventory API must have one starter item, found ${titleProperties.length}`,
    );
  }

  titleProperty.value = types.stringLiteral(title);
  const transformed = transformFromAstSync(ast, source, {
    ast: false,
    babelrc: false,
    cloneInputAst: false,
    code: true,
    configFile: false,
    filename: apiPath,
  });
  if (typeof transformed?.code !== 'string') {
    throw new Error('Inventory Effect API transformation produced no code');
  }
  fs.writeFileSync(apiPath, `${transformed.code}\n`);
}

/**
 * @param {string} projectDir
 * @param {string} expectedRevision
 * @param {Env} env
 * @param {typeof run} runImpl
 * @param {string} label
 */
function assertCleanApplicationGit(
  projectDir,
  expectedRevision,
  env,
  runImpl,
  label,
) {
  const revision = runImpl('git', ['rev-parse', 'HEAD'], {
    cwd: projectDir,
    env,
    stdio: 'pipe',
  }).toLowerCase();
  if (revision !== expectedRevision) {
    throw new Error(
      `${label} application HEAD must be ${expectedRevision}, found ${revision}`,
    );
  }
  const dirty = runImpl(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { cwd: projectDir, env, stdio: 'pipe' },
  );
  if (dirty !== '') {
    throw new Error(`${label} application workspace is dirty: ${dirty}`);
  }
}

/**
 * @param {string} projectDir
 * @param {string} applicationSourceRevision
 * @param {Env} env
 */
function createOperationalIndependenceCommit(
  projectDir,
  applicationSourceRevision,
  env,
  runImpl = run,
) {
  assertCleanApplicationGit(
    projectDir,
    applicationSourceRevision,
    env,
    runImpl,
    'C0',
  );
  const localePath = path.join(
    projectDir,
    'verticals/inventory/locales/en/inventory.json',
  );
  const locale = JSON.parse(fs.readFileSync(localePath, 'utf8'));
  if (locale?.inventory?.widgetBody !== 'Owns a vertical route surface.') {
    throw new Error(
      'Inventory C0 localization widgetBody does not match the generated ERP-10 contract',
    );
  }
  locale.inventory.widgetBody = operationalIndependenceUiValue;
  writeJsonFile(localePath, locale, { atomic: false });

  const apiPath = path.join(projectDir, 'verticals/inventory/api/index.ts');
  setGeneratedInventoryApiTitle(apiPath, operationalIndependenceApiValue);

  const changedBeforeCommit = runImpl(
    'git',
    ['diff', '--name-only', '--no-renames', '--'],
    { cwd: projectDir, env, stdio: 'pipe' },
  );
  const changedPaths = changedBeforeCommit
    .split('\n')
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right));
  if (
    JSON.stringify(changedPaths) !==
    JSON.stringify(operationalIndependenceChangedPaths)
  ) {
    throw new Error(
      `Operational-independence C1 must change only the inventory UI/localization and API response files; found ${changedPaths.join(', ')}`,
    );
  }

  runImpl('git', ['add', '--', ...operationalIndependenceChangedPaths], {
    cwd: projectDir,
    env,
    stdio: 'inherit',
  });
  runImpl(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-gpg-sign',
      '-m',
      'test: rotate inventory operational identity',
    ],
    { cwd: projectDir, env, stdio: 'inherit' },
  );
  const changedRevision = runImpl('git', ['rev-parse', 'HEAD'], {
    cwd: projectDir,
    env,
    stdio: 'pipe',
  }).toLowerCase();
  const parentLine = runImpl(
    'git',
    ['rev-list', '--parents', '-n', '1', changedRevision],
    { cwd: projectDir, env, stdio: 'pipe' },
  ).split(/\s+/u);
  if (parentLine.length !== 2 || parentLine[1] !== applicationSourceRevision) {
    throw new Error(
      'Operational-independence C1 must be one clean commit directly on application C0',
    );
  }
  assertCleanApplicationGit(projectDir, changedRevision, env, runImpl, 'C1');
  // The branch keeps C1; acceptance continues building C0, so HEAD goes back.
  runImpl('git', ['switch', '--detach', applicationSourceRevision], {
    cwd: projectDir,
    env,
    stdio: 'pipe',
  });
  assertCleanApplicationGit(
    projectDir,
    applicationSourceRevision,
    env,
    runImpl,
    'C0',
  );
  return {
    applicationSourceRevision,
    changedPaths,
    changedRevision,
    mutations: {
      apiResponse: {
        path: operationalIndependenceChangedPaths[0],
        value: operationalIndependenceApiValue,
      },
      uiLocalization: {
        path: operationalIndependenceChangedPaths[1],
        value: operationalIndependenceUiValue,
      },
    },
  };
}

// Node and Cloudflare builds both write each app's `.output`, so the Node C0
// artifacts exist only until the Cloudflare build. Prove Node in that window.
/**
 * @param {OperationalInput & {ephemeralWorkDir?: string | undefined, outPath: string, projectDir: string, runImpl?: typeof run}} input
 */
async function proveNodeOperationalIndependence({
  applicationSourceRevision,
  baseline,
  ephemeralWorkDir,
  outPath,
  packageManagerEnv,
  projectDir,
  runImpl = run,
  proveOperationalTargetImpl = proveOperationalTarget,
}) {
  const startedAt = performance.now();
  const evidencePath = operationalIndependenceEvidencePath(outPath);
  if (ephemeralWorkDir !== undefined) {
    const relativeEvidencePath = path.relative(
      path.resolve(ephemeralWorkDir),
      evidencePath,
    );
    if (
      relativeEvidencePath === '' ||
      (!relativeEvidencePath.startsWith('..') &&
        !path.isAbsolute(relativeEvidencePath))
    ) {
      throw new Error(
        `Operational-independence evidence path must survive ephemeral workspace cleanup: ${evidencePath}`,
      );
    }
  }
  const transition = createOperationalIndependenceCommit(
    projectDir,
    applicationSourceRevision,
    packageManagerEnv,
    runImpl,
  );
  const proof = await proveOperationalTargetImpl({
    baseline,
    run: undefined,
    changedRef: transition.changedRevision,
    expectedApiValue: transition.mutations.apiResponse.value,
    expectedUiValue: transition.mutations.uiLocalization.value,
    packageManagerEnv,
  });
  return {
    durationMs: performance.now() - startedAt,
    evidencePath,
    proof,
    transition,
  };
}

/**
 * @param {OperationalInput & {mode: string, node: NodeProof}} input
 */
async function completeOperationalIndependence({
  applicationSourceRevision,
  baseline,
  mode,
  node,
  packageManagerEnv,
  proveOperationalTargetImpl = proveOperationalTarget,
}) {
  const startedAt = performance.now();
  const { evidencePath, transition } = node;
  const cloudflare = await proveOperationalTargetImpl({
    baseline,
    run: undefined,
    changedRef: transition.changedRevision,
    expectedApiValue: transition.mutations.apiResponse.value,
    expectedUiValue: transition.mutations.uiLocalization.value,
    packageManagerEnv,
  });
  const evidence = assembleOperationalEvidence({
    node: node.proof,
    cloudflare,
    out: evidencePath,
  });
  return {
    ...createOperationalIndependenceResultDetails({
      applicationSourceRevision,
      changedRevision: transition.changedRevision,
      evidence,
      evidencePath,
      expectedApiValue: transition.mutations.apiResponse.value,
      expectedChangedPaths: transition.changedPaths,
      expectedUiValue: transition.mutations.uiLocalization.value,
      mode,
    }),
    durationMs: roundDurationMs(
      node.durationMs + performance.now() - startedAt,
    ),
  };
}

/**
 * @param {{status: string, passed: boolean, error: string | null}} receipt
 * @param {unknown} error
 */
function receiptFailure(receipt, error) {
  receipt.status = 'failed';
  receipt.passed = false;
  receipt.error = error instanceof Error ? error.message : String(error);
}

// Both lanes prove the generated consumer workspace against their actual
// registry closure. Fresh semver resolution may legitimately differ after
// publication, so each closure must pass the same complete runtime checks.
/**
 * @param {Profile & {audit: Audit, browserSmokeImpl: typeof runBrowserSmoke, ownedWorkDir: string | undefined,
 * packageManagerEnv: Env, projectDir: string, proveOperationalTargetImpl: typeof proveOperationalTarget,
 * receipt: Receipt, runImpl: typeof run, runtimeArtifactBinding: ReturnType<typeof createRuntimeArtifactBinding>}} input
 */
async function acceptBuiltWorkspace({
  audit,
  mode,
  browserSmokeImpl,
  options,
  outPath,
  ownedWorkDir,
  packageManagerEnv,
  projectDir,
  proveOperationalTargetImpl,
  receipt,
  registryUrl,
  release,
  runImpl,
  runtimeArtifactBinding,
}) {
  /** @type {ReturnType<typeof readWorkspaceAcceptanceArtifacts>} */
  let artifacts;
  /** @type {NodeProof} */
  let operationalNode;
  /** @type {{node?: Baseline, cloudflare?: Baseline}} */
  const operationalBaselines = {};
  const runtimeReports = new Map();
  const runtimeIdentityDetails = new Map();
  await recordAcceptanceResult(receipt, 'install', () =>
    withDuration(() => {
      const beforeInstall = verifyStrictInstallInputs(projectDir, audit, {
        phase: 'before-frozen-install',
      });
      runImpl('pnpm', requiredPnpmCommands.install, {
        cwd: projectDir,
        env: packageManagerEnv,
      });
      const afterInstall = verifyStrictInstallInputs(projectDir, audit, {
        phase: 'after-frozen-install',
      });
      return {
        command: 'pnpm install --frozen-lockfile',
        beforeInstall,
        afterInstall,
        cohort: assertGeneratedCohort(projectDir, release),
        defaultOffRsc: assertDefaultOffRscInstall(
          projectDir,
          audit.closureIdentities,
        ),
        cohortResolution: assertCohortResolutionProvenance(
          projectDir,
          release,
          registryUrl,
          mode,
        ),
      };
    }),
  );

  const { applicationSourceRevision } = await recordAcceptanceResult(
    receipt,
    'pnpm-check',
    () =>
      withDuration(() => {
        installDiagnosticObserver(projectDir, packageManagerEnv, runImpl);
        runImpl('pnpm', requiredPnpmCommands.check, {
          cwd: projectDir,
          env: packageManagerEnv,
        });
        // A real first install materializes pinned generated-workspace assets
        // such as clone-backed agent skills. Snapshot only after lifecycle
        // scripts and the full workspace check have completed so the exact
        // committed source built below is clean and promotable.
        const applicationSourceRevision = snapshotAcceptanceWorkspaceSource(
          projectDir,
          packageManagerEnv,
          runImpl,
        );
        return {
          applicationSourceRevision,
          ...assertWorkspaceCheckContract(projectDir),
        };
      }),
  );

  const smokeContract = readSmokeContract(projectDir).contract;
  const reservedSmokePorts = await reserveAcceptanceSmokePorts(smokeContract);
  /** @type {Env} */
  let deploymentEnv;
  try {
    deploymentEnv = createAcceptanceDeploymentEnv(smokeContract, {
      ...packageManagerEnv,
      ...reservedSmokePorts.portEnv,
    });
    await recordAcceptanceResult(receipt, 'build', () =>
      withDuration(() => {
        runImpl('pnpm', requiredPnpmCommands.build, {
          cwd: projectDir,
          env: createAcceptanceBuildEnv(deploymentEnv),
        });
        operationalBaselines.node = captureOperationalBaseline({
          workspace: projectDir,
          target: 'node',
          ids: operationalIndependenceIds,
          packageManagerEnv: deploymentEnv,
        });
        return { command: 'pnpm build' };
      }),
    );
  } finally {
    await reservedSmokePorts.release();
  }

  if (operationalBaselines.node === undefined)
    throw new Error('Missing Node operational baseline');
  // Cloudflare builds reuse each app's .output directory. Execute and cache
  // the strict Node report while the final Node deployment roots still
  // exist; the receipt loop below consumes this exact report in its normal
  // platform/dimension order.
  const nodeRuntimeReport = await browserSmokeImpl(projectDir, {
    ...runtimeAcceptanceInvocation(mode, 'node'),
    packageManagerEnv: deploymentEnv,
  });
  if (nodeRuntimeReport === null || typeof nodeRuntimeReport !== 'object') {
    throw new Error('Node runtime acceptance did not produce a report');
  }
  const diagnosticDir = process.env[diagnosticsKey];
  if (diagnosticDir !== undefined && diagnosticDir !== '') {
    const log = path.join(nodeRuntimeReport.artifactDir, 'inventory-serve.log');
    captureDiagnosticLog(
      log,
      path.join(diagnosticDir, 'C0-node', 'inventory-serve.log'),
    );
  }
  runtimeReports.set('node', nodeRuntimeReport);

  await recordAcceptanceResult(receipt, 'topology', () =>
    withDuration(() => {
      artifacts = readWorkspaceAcceptanceArtifacts(projectDir);
      return assertTopologyAcceptance(artifacts, options.verticals);
    }),
  );
  await recordAcceptanceResult(receipt, 'module-federation', () =>
    withDuration(() =>
      assertModuleFederationAcceptance(artifacts, options.verticals),
    ),
  );
  await recordAcceptanceResult(receipt, 'api', () =>
    withDuration(() => assertApiAcceptance(artifacts, options.verticals)),
  );
  await recordAcceptanceResult(receipt, 'backend', () =>
    withDuration(() => assertBackendAcceptance(artifacts, options.verticals)),
  );

  // The Cloudflare deploy replaces each app's final `.output` directory.
  // Capture every path-based Node artifact assertion first; the strict Node
  // browser report above and this backend-envelope assertion must describe
  // the same executed deployment roots, not the later Cloudflare staging.
  try {
    operationalNode = await proveNodeOperationalIndependence({
      applicationSourceRevision,
      baseline: operationalBaselines.node,
      ephemeralWorkDir: ownedWorkDir,
      outPath,
      packageManagerEnv: deploymentEnv,
      projectDir,
      runImpl,
      proveOperationalTargetImpl,
    });
  } catch (error) {
    await recordAcceptanceResult(receipt, operationalIndependenceResultId, () =>
      Promise.reject(error),
    );
  }
  await recordAcceptanceResult(receipt, 'cloudflare-build', () =>
    withDuration(() => {
      try {
        runImpl('pnpm', requiredPnpmCommands.cloudflareBuild, {
          cwd: projectDir,
          env: createAcceptanceBuildEnv(deploymentEnv),
        });
      } catch (error) {
        const diagnosticDir = process.env[diagnosticsKey];
        if (diagnosticDir !== undefined && diagnosticDir !== '') {
          try {
            captureFailedCloudflareModules(projectDir, diagnosticDir);
          } catch {
            console.error('Could not capture failed Cloudflare build modules');
          }
        }
        throw error;
      }
      operationalBaselines.cloudflare = captureOperationalBaseline({
        workspace: projectDir,
        target: 'cloudflare',
        ids: operationalIndependenceIds,
        packageManagerEnv: deploymentEnv,
      });
      return { command: 'pnpm cloudflare:build' };
    }),
  );
  for (const platform of runtimeAcceptancePlatforms) {
    for (const dimension of runtimeAcceptanceDimensions) {
      const resultId = `${platform}-${dimension}`;
      const details = await recordAcceptanceResult(receipt, resultId, () =>
        withDuration(async () => {
          let report = runtimeReports.get(platform);
          if (report === undefined) {
            report = await browserSmokeImpl(projectDir, {
              ...runtimeAcceptanceInvocation(mode, platform),
              packageManagerEnv: deploymentEnv,
            });
            runtimeReports.set(platform, report);
          }
          return assertRuntimeAcceptanceDimension(report, {
            applicationSourceRevision,
            artifactBinding: runtimeArtifactBinding,
            dimension,
            mode,
            platform,
            verticals: options.verticals,
          });
        }),
      );
      if (dimension === 'release-identity') {
        runtimeIdentityDetails.set(platform, details);
      }
    }
  }
  bindRuntimeIdentityEvidence(
    receipt,
    runtimeIdentityBinding(
      runtimeIdentityDetails.get('node'),
      runtimeIdentityDetails.get('workerd'),
    ),
  );
  const { cloudflare } = operationalBaselines;
  if (cloudflare === undefined)
    throw new Error('Missing Cloudflare operational baseline');
  await recordAcceptanceResult(receipt, operationalIndependenceResultId, () =>
    completeOperationalIndependence({
      applicationSourceRevision,
      baseline: cloudflare,
      mode,
      node: operationalNode,
      packageManagerEnv: deploymentEnv,
      proveOperationalTargetImpl,
    }),
  );
}

/**
 * @param {Profile & {release: Parameters<typeof resolveCreatePackage>[0], registryEnv?: Env, registryTool?: RegistryTool, runIdentity: string,
 * runImpl?: typeof run, browserSmokeImpl?: typeof runBrowserSmoke, auditDependencyClosureImpl?: typeof auditDependencyClosure,
 * proveOperationalTargetImpl?: typeof proveOperationalTarget, now?: DateConstructor, workDir?: string, storeDir?: string}} input
 */
async function runAcceptanceProfile({
  mode,
  release,
  registryUrl,
  registryEnv = {},
  registryTool,
  options,
  outPath,
  runIdentity,
  runImpl = run,
  browserSmokeImpl = runBrowserSmoke,
  auditDependencyClosureImpl = auditDependencyClosure,
  proveOperationalTargetImpl = proveOperationalTarget,
  now = Date,
  workDir: suppliedWorkDir,
  storeDir,
}) {
  if (!['source', 'published'].includes(mode)) {
    throw new Error(
      `Acceptance mode must be source or published, found ${mode}`,
    );
  }
  assertReleaseAcceptanceProfile(options);

  const createPackage = resolveCreatePackage(release, options.createPackage);
  const workDir =
    suppliedWorkDir ??
    fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-release-acceptance-'));
  const ownsWorkDir = suppliedWorkDir === undefined;
  if (ownsWorkDir) {
    startOwnedWorkDirGuardian(workDir);
  }
  try {
    const projectDir = path.join(workDir, options.projectName);
    const runtime = runtimeVersions(runImpl, registryTool);
    // ERP subprocesses take their whole runtime context from the shared owner.
    // Both ERP lanes inherit the browsers the runner provisioned.
    const { env: runtimeEnv } = createAcceptanceRuntimeContext({
      browsers: 'inherited',
      expectedPnpmVersion: release.tools?.pnpm ?? runtime.pnpm,
      registryEnv,
      storeDir,
      runImpl,
      workDir,
    });
    const policy = { mode, release, registryEnv };
    const packageManagerEnv = createAcceptanceWorkspaceEnv(runtimeEnv, policy);
    const receipt = createAcceptanceReceipt({
      release,
      mode,
      profile: options.selectedProfile,
      createPackage,
      runtime,
      registry: {
        ...registryReceiptMetadata({ mode, registryUrl }),
        sourceCandidateTrustPolicyExclude: JSON.parse(
          packageManagerEnv.pnpm_config_trust_policy_exclude ?? '[]',
        ),
      },
      runIdentity,
      now,
    });
    const runtimeArtifactBinding = createRuntimeArtifactBinding(release);

    let failure;
    /** @type {{audit?: Audit}} */
    const supplyChain = {};
    try {
      await recordAcceptanceResult(receipt, 'registry-cohort-integrity', () =>
        withDuration(() =>
          verifyRegistryCohort({
            release,
            registryUrl,
            env: packageManagerEnv,
            workDir,
            // Async runner: the cohort proof verifies packages through a
            // bounded concurrent pool; the profile's shared sync runImpl would
            // serialize it (spawnSync blocks the event loop).
            runImpl: runAsync,
          }),
        ),
      );

      await recordAcceptanceResult(receipt, 'native-create', () =>
        withDuration(() => {
          createWorkspace(
            workDir,
            options.projectName,
            createPackage,
            packageManagerEnv,
            runImpl,
          );
          // The generated project is always-Zephyr by design (the zephyr-gating
          // policy forbids disabling it), and zephyr-agent requires git identity
          // and a remote origin to initialize a build — a hard requirement in CI.
          // The create CLI initializes Git without committing before install.
          // Set the acceptance author and remote here; the checked workspace is
          // committed with hooks after installation, before its first build.
          // This origin is never fetched; Zephyr only parses the URL to identify
          // the repository. No Zephyr token is set, so nothing
          // is uploaded: this exercises "builds with Zephyr present, without a
          // Zephyr account".
          configureAcceptanceWorkspaceGit(
            projectDir,
            packageManagerEnv,
            runImpl,
          );
          return {
            runner: 'pnpm dlx',
            exactSpecifier: createPackage.exactSpecifier,
            projectName: options.projectName,
          };
        }),
      );

      await recordAcceptanceResult(receipt, 'vertical-additions', () =>
        withDuration(() => {
          for (const vertical of options.verticals) {
            addVertical(
              projectDir,
              vertical,
              createPackage,
              packageManagerEnv,
              runImpl,
            );
          }
          return {
            count: options.verticals.length,
            verticals: options.verticals,
            frameworkVersion: createPackage.frameworkVersion,
            ...scaffoldFiles(projectDir),
          };
        }),
      );

      await recordAcceptanceResult(receipt, 'generate-lockfile', () =>
        withDuration(() => {
          runImpl('pnpm', requiredPnpmCommands.lockfileOnly, {
            cwd: projectDir,
            env: packageManagerEnv,
          });
          return {
            command: 'pnpm install --lockfile-only --ignore-scripts',
            lockfile: 'pnpm-lock.yaml',
          };
        }),
      );

      await recordAcceptanceResult(receipt, 'dependency-closure-audit', () =>
        withDuration(async () => {
          const audit = await auditDependencyClosureImpl({
            parseYamlImpl: undefined,
            projectDir,
            release,
            registryUrl,
            runImpl,
          });
          bindSupplyChainEvidence(receipt, audit.digests);
          supplyChain.audit = audit;
          return {
            candidateDiscovery: audit.candidateDiscovery,
            closureCount: audit.closureCount,
            closureIdentities: audit.closureIdentities,
            digests: audit.digests,
            importerCount: audit.importerCount,
            lockfileVersion: audit.lockfileVersion,
            registryMetadataCount: audit.registryMetadataCount,
            workspacePolicySha256: audit.workspacePolicySha256,
          };
        }),
      );

      if (supplyChain.audit === undefined)
        throw new Error('Missing dependency closure audit');
      await acceptBuiltWorkspace({
        audit: supplyChain.audit,
        mode,
        browserSmokeImpl,
        options,
        outPath,
        ownedWorkDir: ownsWorkDir ? workDir : undefined,
        packageManagerEnv,
        projectDir,
        proveOperationalTargetImpl,
        receipt,
        registryUrl,
        release,
        runImpl,
        runtimeArtifactBinding,
      });
    } catch (error) {
      failure =
        error instanceof Error
          ? error
          : new Error(String(error), { cause: error });
    }

    finalizeAcceptanceReceipt(receipt, failure);
    if (failure === undefined) {
      try {
        const expectations = {
          release,
          profileId: options.selectedProfile.id,
          runIdentity,
          expectedMode: mode,
        };
        assertAcceptanceReceipt(receipt, expectations);
      } catch (error) {
        failure =
          error instanceof Error
            ? error
            : new Error(String(error), { cause: error });
        receiptFailure(receipt, error);
      }
    }
    writeJsonFile(outPath, receipt, { atomic: false });
    if (failure !== undefined) {
      throw failure;
    }
    return receipt;
  } finally {
    if (ownsWorkDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

export {
  acceptancePlaywrightInstallArgs,
  assertCohortResolutionProvenance,
  assertDefaultOffRscInstall,
  configureAcceptanceWorkspaceGit,
  createAcceptanceBuildEnv,
  createAcceptanceDeploymentEnv,
  createAcceptancePackageManagerEnv,
  createAcceptanceRuntimeContext,
  createOperationalIndependenceCommit,
  createRuntimeArtifactBinding,
  diagnosticObserverSource,
  diagnosticProducer,
  inheritedPlaywrightBrowsersPath,
  installDiagnosticObserver,
  operationalIndependenceIds,
  requiredPnpmCommands,
  reserveAcceptanceSmokePorts,
  resolveExactPnpmExecutable,
  runAcceptanceProfile,
  snapshotAcceptanceWorkspaceSource,
  withAcceptancePlaywrightBrowsersPath,
};
