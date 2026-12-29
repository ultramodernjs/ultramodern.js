#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fsKit from '../lib/fs-kit.js';
import processKit from '../lib/process-kit.js';
import {
  readNodeBackendFederationProof,
  runNodeBackendFederationProof,
} from './browser-smoke/backend-evidence.mjs';
import {
  assertLocalPortsAvailable,
  launchBrowser,
  startServer,
  startWorkerdProof,
} from './browser-smoke/bootstrap.mjs';
import { validateBrowserTarget } from './browser-smoke/browser-validate.mjs';
import {
  BrowserSmokeError,
  isBrowserConsumer,
  isBrowserProducer,
  normalizeSmokeContract,
  parseArgs,
  readSmokeContract,
} from './browser-smoke/contract.mjs';
import { validateFailureIsolation } from './browser-smoke/failure-isolation.mjs';
import {
  validateHttpTarget,
  waitForTarget,
} from './browser-smoke/http-validate.mjs';
import { readCombinedLogTail } from './browser-smoke/log-tail.mjs';
import {
  bindContractToReleaseIdentity,
  createRuntimeEvidence,
  readNodeBackendArtifactEvidence,
} from './browser-smoke/runtime-evidence.mjs';
import {
  assertLocalTargetPorts,
  createSmokeTargets,
  orderTargetsForLocalStartup,
} from './browser-smoke/targets.mjs';
import {
  parseYamlFile,
  validateExactExclusions,
} from './published-create-proof/dependency-closure-audit.mjs';
import {
  authenticatedCompilerTrustExclusions,
  reviewedCompilerTrustExclusions,
} from './published-create-proof/package-cohort.mjs';
import { createAcceptanceWorkspaceEnv } from './published-create-proof/process.mjs';

export {
  findDuplicateStylesheetHrefs,
  isFatalConsoleMessage,
  remoteBoundaryCandidates,
  validateBrowserTarget,
} from './browser-smoke/browser-validate.mjs';
export {
  BrowserSmokeError,
  normalizeSmokeContract,
  parseArgs,
  readSmokeContract,
} from './browser-smoke/contract.mjs';
export {
  validateHttpTarget,
  waitForTarget,
} from './browser-smoke/http-validate.mjs';
export {
  createSmokeTargets,
  orderTargetsForLocalStartup,
} from './browser-smoke/targets.mjs';
export { assertLocalPortsAvailable };

const { writeJsonFile } = fsKit;
const { writeStream } = processKit;

/**
 * @typedef {ReturnType<typeof pinnedJson>['pin']} EvidencePin
 * @typedef {Record<string, {status: string}>} RuntimeEvidence
 * @typedef {ReturnType<typeof readSmokeContract>['contract']['apps'][number]} TopologyApp
 * @typedef {ReturnType<typeof bindContractToReleaseIdentity>['apps'][number]} ReleaseApp
 * @typedef {import('./browser-smoke/contract.mjs').BrowserApp & {staticDelivery?:import('./browser-smoke/runtime-evidence.mjs').StaticDelivery} & Pick<TopologyApp | ReleaseApp, 'id' | 'kind' | 'path' | 'surfaceProfile' | 'marker' | 'deliveryUnit'>} SmokeApp
 * @typedef {NonNullable<Parameters<typeof authenticatedCompilerTrustExclusions>[0]>} CompilerRelease
 * @typedef {{apps: SmokeApp[]}} SmokeContract
 * @typedef {{type: string, status: string, actual?: unknown, expected?: unknown,
 *   apiResponse?: {body?: {items?: {marker?: {buildMarker: string, sourceRevision: string, version: string, unitId: string}}[]}}}} PriorAssertion
 * @typedef {{appId: string, baseUrl: string, status: string, assertions: PriorAssertion[]}} PriorResult
 * @typedef {{projectDir: string, artifactDir: string, out: string, mode?: string,
 *   artifactMode?: string | undefined, platform?: string | undefined, shellRuntime?: string, generatedAt?: string,
 *   contract?: SmokeContract, contractPath?: string, continueFrom?: string, backendReport?: string,
 *   processEnv?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, timeoutMs?: number, retryDelayMs?: number,
 *   browserProvider?: Parameters<typeof launchBrowser>[0], startServerImpl?: typeof startServer,
 *   startWorkerdProofImpl?: typeof startWorkerdProof, preflightLocalPortsImpl?: typeof assertLocalPortsAvailable,
 *   validateBrowserTargetImpl?: typeof validateBrowserTarget}} SmokeOptions
 * @typedef {{priorReport: EvidencePin, reusedStages: string[], completedStages: string[],
 *   backendReport?: EvidencePin, compilerManifests?: EvidencePin[]}} ContinuationStages
 */

/** @param {RuntimeEvidence} evidence */
export function assertStrictRuntimeEvidence(evidence) {
  const failedEvidence = Object.entries(evidence).filter(
    ([, dimension]) => dimension?.status !== 'pass',
  );
  if (failedEvidence.length > 0) {
    throw new BrowserSmokeError(
      `Strict runtime evidence failed: ${failedEvidence
        .map(([dimension]) => dimension)
        .join(', ')}`,
      {
        failedEvidence: Object.fromEntries(failedEvidence),
      },
    );
  }
}

/** @param {string} filename */
function pinnedJson(filename) {
  const resolved = path.resolve(filename);
  const stat = fs.lstatSync(resolved);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    fs.realpathSync(resolved) !== resolved
  ) {
    throw new BrowserSmokeError(
      'Continuation evidence must be an ordinary physical file',
      { path: resolved },
    );
  }
  const bytes = fs.readFileSync(resolved);
  return {
    value: JSON.parse(bytes.toString('utf8')),
    pin: {
      path: resolved,
      byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  };
}

/**
 * @param {string} projectDir
 * @param {NodeJS.ProcessEnv} [environment]
 * @param {{mode?: string, release?: CompilerRelease}} [context]
 */
export function createAcceptedNodeProofEnvironment(
  projectDir,
  environment = process.env,
  context = {},
) {
  const {
    value: { settings },
  } = pinnedJson(
    path.join(projectDir, 'node_modules/.pnpm-workspace-state-v1.json'),
  );
  if (
    settings?.trustPolicy !== 'no-downgrade' ||
    (settings.enableGlobalVirtualStore !== undefined &&
      typeof settings.enableGlobalVirtualStore !== 'boolean')
  )
    throw new BrowserSmokeError(
      'Continuation requires the original strict pnpm install settings',
    );
  const policy = parseYamlFile(
    path.join(projectDir, 'pnpm-workspace.yaml'),
    undefined,
    { singleDocument: true },
  );
  if (
    policy?.trustPolicy !== 'no-downgrade' ||
    policy.trustPolicyIgnoreAfter !== 1440
  ) {
    throw new BrowserSmokeError(
      'Continuation requires unchanged native pnpm workspace policy',
    );
  }
  const nativeTrustExclusions = validateExactExclusions(
    policy.trustPolicyExclude === undefined ? [] : policy.trustPolicyExclude,
    'Continuation native trust exclusions',
  );
  const savedTrustExclusions = validateExactExclusions(
    settings.trustPolicyExclude === undefined
      ? []
      : settings.trustPolicyExclude,
    'Continuation installed trust exclusions',
  );
  // Plain consumer browser continuation has no release harness context. It
  // may retain this reviewed exact compiler exception, never another release.
  const compilerTrustExclusions =
    context.release != null
      ? authenticatedCompilerTrustExclusions(context.release)
      : reviewedCompilerTrustExclusions(nativeTrustExclusions);
  if (
    JSON.stringify(nativeTrustExclusions) !==
    JSON.stringify(compilerTrustExclusions)
  ) {
    throw new BrowserSmokeError(
      'Continuation requires native consumer trust policy without exclusions other than the authenticated exact compiler',
    );
  }
  /** @type {{mode: string, release: CompilerRelease, registryEnv: Record<string,string>} | undefined} */
  let trustContext;
  if (
    !compilerTrustExclusions.every(selector =>
      savedTrustExclusions.includes(selector),
    )
  ) {
    throw new BrowserSmokeError(
      'Continuation requires the installed authenticated exact compiler trust exclusions',
    );
  }
  const candidateTrustExclusions = savedTrustExclusions.filter(
    selector => !compilerTrustExclusions.includes(selector),
  );
  if (candidateTrustExclusions.length > 0) {
    if (context.mode !== 'source' || context.release == null) {
      throw new BrowserSmokeError(
        'Saved source candidate trust exclusions require an authenticated release. Use run-release-acceptance.mjs --continue-from source-node or source-workerd.',
      );
    }
    trustContext = {
      mode: 'source',
      release: context.release,
      registryEnv: {
        PNPM_CONFIG_TRUST_POLICY_EXCLUDE: JSON.stringify(
          candidateTrustExclusions,
        ),
      },
    };
  }
  return createAcceptanceWorkspaceEnv(
    {
      ...environment,
      CI: 'true',
      ...(settings.enableGlobalVirtualStore === undefined
        ? {}
        : {
            pnpm_config_enable_global_virtual_store: String(
              settings.enableGlobalVirtualStore,
            ),
          }),
    },
    trustContext,
  );
}

/** @param {{options: SmokeOptions, contract: SmokeContract, contractPath: string,
 * targets: {app: SmokeApp, baseUrl: string}[]}} input */
export function readNodeBrowserContinuation({
  options,
  contract,
  contractPath,
  targets,
}) {
  if (options.continueFrom === undefined)
    throw new BrowserSmokeError('Continuation requires a prior report');
  const { value: prior, pin } = pinnedJson(options.continueFrom);
  const reject = () => {
    throw new BrowserSmokeError(
      'Continuation requires the unchanged passed Node browser stage',
      { priorReport: pin },
    );
  };
  if (
    prior.schemaVersion !== 1 ||
    prior.status !== 'fail' ||
    prior.error !== 'Node backend federation proof failed' ||
    prior.errorDetails?.exitCode !== 1 ||
    prior.errorDetails?.signal !== null ||
    prior.mode !== 'local' ||
    prior.artifactMode !== 'source' ||
    prior.platform !== 'node' ||
    prior.shellRuntime !== 'node' ||
    path.resolve(prior.projectDir ?? '') !== path.resolve(options.projectDir) ||
    prior.contractPath !== contractPath ||
    !Array.isArray(prior.skipped) ||
    prior.skipped.length !== 0 ||
    !Array.isArray(prior.results) ||
    prior.results.length !== targets.length ||
    Object.keys(prior.targetRuntimes ?? {}).length !== targets.length ||
    path.resolve(options.out) === pin.path ||
    path.resolve(prior.artifactDir ?? '') === path.resolve(options.artifactDir)
  )
    reject();
  /** @type {PriorResult[]} */
  const results = prior.results;
  if (new Set(results.map(result => result.appId)).size !== targets.length)
    reject();
  for (const target of targets) {
    const result = results.find(item => item.appId === target.app.id);
    if (
      result == null ||
      result.status !== 'pass' ||
      result.baseUrl !== target.baseUrl ||
      prior.targetRuntimes?.[target.app.id] !== 'node' ||
      !Array.isArray(result.assertions) ||
      result.assertions.some(
        assertion =>
          assertion.status !== 'pass' ||
          ['backend-federation-network', 'failure-isolation'].includes(
            assertion.type,
          ),
      )
    )
      return reject();
    if (target.app.staticDelivery !== undefined) {
      if (
        isBrowserProducer(target.app) &&
        !['mf-manifest', 'mf-manifest-json'].every(type =>
          result.assertions.some(assertion => assertion.type === type),
        )
      )
        reject();
      continue;
    }
    const requiredTypes = [
      'ssr-route',
      'css-root-marker',
      ...(isBrowserProducer(target.app)
        ? ['mf-manifest', 'mf-manifest-json']
        : []),
      'locale-json',
      'browser-css-root-marker',
      'stylesheet-evidence',
      'stylesheet-href-dedupe',
      'browser-diagnostics',
      'no-js-ssr-css-root-marker',
      'no-js-stylesheet-href-dedupe',
      'no-js-ssr-failed-responses',
      ...(target.app.kind === 'shell'
        ? isBrowserConsumer(target.app)
          ? [
              'shell-server-rendered-composition',
              'shell-hydration-dom-identity',
              'shell-mf-network-evidence',
              'shell-composition-boundary',
              'no-js-shell-composition-boundary',
            ]
          : []
        : target.app.surfaceProfile === 'ui-only'
          ? ['localized-router-navigation']
          : [
              'effect-readiness',
              'backend-json-smoke',
              'backend-driven-ui',
              'localized-router-navigation',
            ]),
    ];
    if (
      requiredTypes.some(
        type => !result.assertions.some(assertion => assertion.type === type),
      )
    )
      reject();
    for (const type of [
      'ui-marker-html',
      'browser-ui-marker',
      'no-js-ssr-ui-marker',
    ]) {
      const assertions = result.assertions.filter(
        assertion => assertion.type === type,
      );
      if (
        assertions.length !== 1 ||
        assertions[0]?.actual !== target.app.marker.build ||
        assertions[0]?.expected !== target.app.marker.build
      )
        reject();
    }
    if (
      target.app.kind === 'vertical' &&
      target.app.surfaceProfile !== 'ui-only'
    ) {
      const observed = result.assertions.find(
        assertion => assertion.type === 'backend-driven-ui',
      );
      const marker = observed?.apiResponse?.body?.items?.[0]?.marker;
      if (
        marker == null ||
        marker.buildMarker !== target.app.marker.build ||
        !('sourceRevision' in target.app.marker) ||
        typeof target.app.marker.sourceRevision !== 'string' ||
        typeof target.app.deliveryUnit.version !== 'string' ||
        typeof target.app.deliveryUnit.unitId !== 'string' ||
        marker.sourceRevision !== target.app.marker.sourceRevision ||
        marker.version !== target.app.deliveryUnit.version ||
        marker.unitId !== target.app.deliveryUnit.unitId
      )
        reject();
    }
  }
  /** @type {RuntimeEvidence} */
  const evidence = createRuntimeEvidence({
    artifactMode: 'source',
    contract,
    platform: 'node',
    projectDir: options.projectDir,
    results,
  });
  for (const dimension of [
    'ssr',
    ...(contract.apps.some(
      app =>
        isBrowserProducer(app) ||
        (app.kind === 'shell' && isBrowserConsumer(app)),
    )
      ? ['browser-mf']
      : []),
    'api',
    'backend-driven-ui',
    'release-identity',
    ...(contract.apps.some(app => app.staticDelivery)
      ? ['static-documents']
      : []),
  ]) {
    if (evidence[dimension]?.status !== 'pass') reject();
  }
  return { priorReport: pin, results: structuredClone(results) };
}

/** @param {SmokeOptions} options */
export async function runUltramodernBrowserSmoke(options) {
  const { backendReport } = options;
  const hasBackendReport = backendReport != null && backendReport.length > 0;
  const isContinuation = (options.continueFrom?.length ?? 0) > 0;
  const hasArtifactMode = (options.artifactMode?.length ?? 0) > 0;
  const strictRelease = hasArtifactMode && (options.platform?.length ?? 0) > 0;
  if (hasBackendReport && !isContinuation) {
    throw new BrowserSmokeError('backendReport requires continueFrom');
  }
  if (
    isContinuation &&
    (options.mode !== 'local' ||
      options.artifactMode !== 'source' ||
      options.platform !== 'node' ||
      (options.shellRuntime ?? 'node') !== 'node')
  ) {
    throw new BrowserSmokeError(
      'Continuation requires local source/node release smoke',
    );
  }
  if (
    (options.artifactMode === undefined) !==
    (options.platform === undefined)
  ) {
    throw new BrowserSmokeError(
      'artifactMode and platform must be provided together for strict release smoke',
    );
  }
  if (
    hasArtifactMode &&
    options.mode === 'local' &&
    (options.shellRuntime ?? 'node') !== options.platform
  ) {
    throw new BrowserSmokeError(
      'Strict local release smoke requires shellRuntime to match platform',
    );
  }
  const { contract: sourceContract, contractPath } =
    options.contract != null
      ? {
          contract: normalizeSmokeContract(options.contract, {
            sourcePath: options.contractPath,
          }),
          contractPath: options.contractPath ?? '<provided>',
        }
      : readSmokeContract(options.projectDir);
  /** @type {SmokeContract} */
  const contract = strictRelease
    ? bindContractToReleaseIdentity({
        contract: sourceContract,
        platform: options.platform,
        projectDir: options.projectDir,
      })
    : sourceContract;
  const { skipped, targets } = createSmokeTargets(contract, options);
  if (
    hasArtifactMode &&
    (targets.length === 0 ||
      targets.length !== contract.apps.length ||
      skipped.length > 0)
  ) {
    throw new BrowserSmokeError(
      'Strict release smoke requires one executable target for every contract app',
      {
        appIds: contract.apps.map(app => app.id),
        skipped,
        targetAppIds: targets.map(target => target.app.id),
      },
    );
  }
  const continuation = isContinuation
    ? readNodeBrowserContinuation({ options, contract, contractPath, targets })
    : undefined;
  const waitOptions = {
    ...(options.retryDelayMs === undefined
      ? {}
      : { retryDelayMs: options.retryDelayMs }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  };
  const executionOptions =
    continuation !== undefined
      ? {
          ...options,
          processEnv: createAcceptedNodeProofEnvironment(options.projectDir, {
            ...process.env,
            ...options.processEnv,
          }),
        }
      : options;
  const currentBackendArtifacts = () =>
    contract.apps
      .filter(
        app => app.kind === 'vertical' && app.surfaceProfile !== 'ui-only',
      )
      .map(app => {
        const evidence = readNodeBackendArtifactEvidence(
          options.projectDir,
          app,
        );
        return {
          ...evidence,
          identity: {
            ...evidence.identity,
            unitId: app.deliveryUnit.unitId,
            packageName: app.deliveryUnit.packageName,
          },
        };
      });
  const expectedBackendArtifacts =
    strictRelease && options.platform === 'node'
      ? currentBackendArtifacts()
      : undefined;
  const compilerPins =
    continuation !== undefined
      ? contract.apps
          .filter(app => app.surfaceProfile !== 'api-only')
          .map(
            app =>
              pinnedJson(
                path.join(
                  options.projectDir,
                  app.path,
                  '.output/node/renderer-build.json',
                ),
              ).pin,
          )
      : [];
  /** @type {{schemaVersion: number, artifactMode: string | undefined, artifactDir: string, contractPath: string,
   * generatedAt: string, mode: string | undefined, platform: string | undefined, projectDir: string, shellRuntime: string,
   * results: {appId: string, assertions: unknown[], baseUrl: string, status: string}[],
   * continuation?: ContinuationStages, skipped: typeof skipped, status: string,
   * targetRuntimes: Record<string, string>, evidence?: RuntimeEvidence, error?: string,
   * errorDetails?: Record<string, unknown>}} */
  const report = {
    schemaVersion: 1,
    artifactMode: options.artifactMode,
    artifactDir: options.artifactDir,
    contractPath,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    mode: options.mode,
    platform: options.platform,
    projectDir: options.projectDir,
    shellRuntime:
      options.mode === 'public'
        ? (options.platform ?? 'workerd')
        : (options.shellRuntime ?? 'node'),
    results: continuation?.results ?? [],
    ...(continuation !== undefined
      ? {
          continuation: {
            priorReport: continuation.priorReport,
            reusedStages: ['http-browser-no-js'],
            completedStages: [],
          },
        }
      : {}),
    skipped,
    status: 'running',
    targetRuntimes: {},
  };
  const servers = [];
  const serversByAppId = new Map();
  let browser;
  let localStartupOrder;
  if (options.mode === 'local') {
    assertLocalTargetPorts(targets);
    localStartupOrder = orderTargetsForLocalStartup(targets);
  }
  const startServerImpl = options.startServerImpl ?? startServer;
  const validateBrowserTargetImpl =
    options.validateBrowserTargetImpl ?? validateBrowserTarget;

  try {
    if (localStartupOrder !== undefined) {
      const preflightLocalPortsImpl =
        options.preflightLocalPortsImpl ?? assertLocalPortsAvailable;
      await preflightLocalPortsImpl(localStartupOrder.validation);
      if (report.shellRuntime === 'workerd') {
        if (localStartupOrder.shells.length !== 1) {
          throw new BrowserSmokeError(
            'workerd browser smoke requires exactly one shell target',
          );
        }
        const startWorkerdProofImpl =
          options.startWorkerdProofImpl ?? startWorkerdProof;
        const server = await startWorkerdProofImpl({
          ...options,
          requireTargetUrls: true,
        });
        servers.push(server);
        if (
          server.targetUrls == null ||
          typeof server.targetUrls !== 'object'
        ) {
          throw new BrowserSmokeError(
            'strict all-workerd browser smoke requires a workerd URL for every target',
          );
        }
        for (const target of localStartupOrder.validation) {
          const targetUrl = server.targetUrls[target.app.id];
          if (typeof targetUrl !== 'string' || targetUrl.length === 0) {
            throw new BrowserSmokeError(
              `workerd proof did not publish a URL for ${target.app.id}`,
            );
          }
          target.baseUrl = targetUrl;
          target.port = Number(new URL(targetUrl).port);
          serversByAppId.set(target.app.id, server);
          report.targetRuntimes[target.app.id] =
            target.app.staticDelivery?.mode === 'assets-only'
              ? 'assets-only'
              : 'workerd';
          await waitForTarget(target, {
            fetchImpl: options.fetchImpl ?? fetch,
            requireManifest: isBrowserProducer(target.app),
            ...waitOptions,
            serverExit: server.exited,
            serverLogPath: server.logPath,
          });
        }
      } else {
        for (const layer of localStartupOrder.remoteLayers) {
          const layerServers = layer.map(target => {
            const server = startServerImpl(target, executionOptions);
            servers.push(server);
            serversByAppId.set(target.app.id, server);
            report.targetRuntimes[target.app.id] = 'node';
            return { target, server };
          });
          await Promise.all(
            layerServers.map(({ target, server }) =>
              waitForTarget(target, {
                fetchImpl: options.fetchImpl ?? fetch,
                requireManifest: isBrowserProducer(target.app),
                ...waitOptions,
                serverExit: server.exited,
                serverLogPath: server.logPath,
              }),
            ),
          );
        }
        for (const target of localStartupOrder.shells) {
          const server = startServerImpl(target, executionOptions);
          servers.push(server);
          serversByAppId.set(target.app.id, server);
          report.targetRuntimes[target.app.id] = 'node';
          await waitForTarget(target, {
            fetchImpl: options.fetchImpl ?? fetch,
            requireManifest: isBrowserProducer(target.app),
            ...waitOptions,
            serverExit: server.exited,
            serverLogPath: server.logPath,
          });
        }
      }
    }

    if (targets.length === 0) {
      report.status = 'skipped';
      writeJsonFile(options.out, report, { atomic: false });
      return report;
    }

    const validationTargets = localStartupOrder?.validation ?? targets;
    if (continuation === undefined) {
      browser = await launchBrowser(options.browserProvider);
      for (const target of validationTargets) {
        try {
          const httpAssertions = await validateHttpTarget(target, {
            fetchImpl: options.fetchImpl ?? fetch,
          });
          const runtime =
            report.targetRuntimes[target.app.id] ??
            options.platform ??
            (options.mode === 'public'
              ? 'workerd'
              : (options.shellRuntime ?? 'node'));
          report.targetRuntimes[target.app.id] ??= runtime;
          const browserAssertions = await validateBrowserTargetImpl(
            target,
            browser,
            {
              artifactDir: options.artifactDir,
              runtime,
              targets,
            },
          );
          report.results.push({
            appId: target.app.id,
            assertions: [...httpAssertions, ...browserAssertions],
            baseUrl: target.baseUrl,
            status: 'pass',
          });
        } catch (error) {
          if (error instanceof BrowserSmokeError) {
            error.details = {
              ...error.details,
              appId: target.app.id,
            };
          }
          throw error;
        }
      }
    }

    if (strictRelease) {
      if (
        options.platform === 'node' &&
        contract.apps.some(
          app => app.kind === 'vertical' && app.surfaceProfile !== 'ui-only',
        )
      ) {
        const backendReportPin = hasBackendReport
          ? pinnedJson(backendReport).pin
          : undefined;
        const backendAssertions = hasBackendReport
          ? readNodeBackendFederationProof({
              projectDir: options.projectDir,
              reportPath: backendReport,
              expectedArtifacts: expectedBackendArtifacts,
            })
          : runNodeBackendFederationProof({
              artifactDir: options.artifactDir,
              projectDir: options.projectDir,
              expectedArtifacts: expectedBackendArtifacts,
              processEnv:
                continuation === undefined
                  ? undefined
                  : executionOptions.processEnv,
            });
        for (const assertion of backendAssertions) {
          const result = report.results.find(
            candidate => candidate.appId === assertion.appId,
          );
          result?.assertions.push(assertion);
        }
        if (report.continuation !== undefined) {
          if (backendReportPin !== undefined) {
            report.continuation.backendReport = backendReportPin;
            if (
              pinnedJson(backendReportPin.path).pin.sha256 !==
              backendReportPin.sha256
            )
              throw new BrowserSmokeError(
                'Reused backend report changed during continuation',
              );
            report.continuation.reusedStages.push('node-backend-federation');
          } else {
            report.continuation.completedStages.push('node-backend-federation');
          }
        }
      }
      const failureIsolationAssertions = await validateFailureIsolation({
        fetchImpl: options.fetchImpl ?? fetch,
        options: executionOptions,
        platform: options.platform,
        servers,
        serversByAppId,
        startServerImpl,
        targets: validationTargets,
      });
      for (const assertion of failureIsolationAssertions) {
        const result = report.results.find(
          candidate => candidate.appId === assertion.appId,
        );
        result?.assertions.push(assertion);
      }
      if (
        report.continuation !== undefined &&
        failureIsolationAssertions.length > 0
      )
        report.continuation.completedStages.push('node-failure-isolation');
      report.evidence = createRuntimeEvidence({
        artifactMode: options.artifactMode,
        contract,
        platform: options.platform,
        projectDir: options.projectDir,
        results: report.results,
      });
      assertStrictRuntimeEvidence(report.evidence);
      if (report.continuation !== undefined) {
        if (
          pinnedJson(report.continuation.priorReport.path).pin.sha256 !==
            report.continuation.priorReport.sha256 ||
          compilerPins.some(
            pin => pinnedJson(pin.path).pin.sha256 !== pin.sha256,
          ) ||
          JSON.stringify(expectedBackendArtifacts) !==
            JSON.stringify(currentBackendArtifacts())
        ) {
          throw new BrowserSmokeError(
            'Pinned Node evidence changed during continuation',
          );
        }
        report.continuation.compilerManifests = compilerPins;
        report.continuation.completedStages.push('strict-runtime-evidence');
      }
    }
    report.status = 'pass';
    writeJsonFile(options.out, report, { atomic: false });
    return report;
  } catch (error) {
    report.status = 'fail';
    report.error = error instanceof Error ? error.message : String(error);
    if (error instanceof BrowserSmokeError && error.details != null) {
      /** @type {{appId?: unknown, logPath?: unknown, logTail?: unknown}} */
      const details = { ...error.details };
      const owningServer =
        typeof details.appId === 'string'
          ? serversByAppId.get(details.appId)
          : undefined;
      if (
        typeof owningServer?.logPath === 'string' &&
        owningServer.logPath.length > 0
      ) {
        details.logPath ??= owningServer.logPath;
        details.logTail ??= readCombinedLogTail(owningServer.logPath);
      }
      report.errorDetails = details;
    }
    writeJsonFile(options.out, report, { atomic: false });
    throw error;
  } finally {
    if (browser != null) {
      await browser.close();
    }
    await Promise.allSettled(servers.map(server => server.stop()));
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = await runUltramodernBrowserSmoke(options);
  await writeStream(
    process.stdout,
    `[ultramodern-browser-smoke] ${report.status}: ${options.out}\n`,
  );
  process.exit(report.status === 'pass' || report.status === 'skipped' ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`[ultramodern-browser-smoke] ${error.message}\n`);
    process.exitCode = 1;
  });
}
