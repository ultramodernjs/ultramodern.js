import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_KIND,
  MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION,
  SHELL_RELEASE_ENVELOPE_KIND,
} from '../../../packages/solutions/app-tools-extensions/src/release-envelope/contract.mjs';
import { assertCleanCommittedSource } from '../../ultramodern-publish/lib/release-source-state.mjs';
import { appPortEnv, readSmokeContract } from '../browser-smoke/contract.mjs';
import {
  assembleOperationalEvidence,
  captureOperationalBaseline,
  proveOperationalTarget,
  readAndVerifyEnvelope,
} from '../operational-independence.mjs';
import { createAcceptedNodeProofEnvironment } from '../run-browser-smoke.mjs';
import {
  assertApiAcceptance,
  assertBackendAcceptance,
  assertModuleFederationAcceptance,
  assertTopologyAcceptance,
  captureNodeDeployment,
  readWorkspaceAcceptanceArtifacts,
} from './acceptance-assertions.mjs';
import {
  assertOperationalIndependenceResultDetails,
  assertReleaseAcceptanceProfile,
  assertRuntimeAcceptanceDimension,
  createOperationalIndependenceResultDetails,
  createReleaseArtifactBinding,
  operationalIndependenceEvidencePath,
  operationalIndependenceResultId,
  projectRuntimeArtifactBinding,
  releaseBuildScripts,
  releaseIdentityCoherence,
  rendererReleaseCoherence,
  runtimeAcceptanceDimensions,
  runtimeAcceptanceInvocation,
  runtimeIdentityBinding,
} from './acceptance-contract.mjs';
import {
  finalizeAcceptanceReceipt,
  recordAcceptanceResult,
  verifyAcceptanceReceiptOperationalEvidence,
} from './acceptance-receipt.mjs';
import { repoRoot, writeJsonFile } from './constants.mjs';
import { roundDurationMs, run } from './process.mjs';
import {
  parsePriorCloudflareBuildAttribution,
  parsePriorNodeBuildAttribution,
  readPriorCloudflareBuildAttribution,
  readPriorNodeBuildAttribution,
} from './source-node-attribution.mjs';

/**
 * @typedef {{source:{commit:string},release:object,manifestSha256:string,cohortDigest:string,packages:readonly {sourceName:string}[]}} Release
 * @typedef {ReturnType<typeof readRuntimeReport>} Descriptor
 * @typedef {{path:string,sha256:string,byteLength:number}} Pin
 * @typedef {{appId:string,baseUrl:string,status:string,assertions:{type:string,status:string,actual:unknown,expected:unknown}[]}} TargetResult
 * @typedef {{projectDir:string,mode:string,schemaVersion:number,results:TargetResult[],targetRuntimes:Record<string,string>}} RuntimeReport
 * @typedef {{buildMarker:string,sourceRevision:string,releaseVersion:string,unitId:string}} Identity
 * @typedef {{appId:string,path:string,directory:string,rendererManifestPath:string,identity:Identity,rendererManifest:{schema:string,version:number,sourceRevision:string,buildId:string,entries:Record<string,{appId:string,buildId:string}>,routerBindings:unknown,profile:{renderer:string,protocolVersion:number,compiler:unknown,hydration:unknown,router:unknown}},releaseEnvelope:{schemaVersion:number,kind:string,target:string,identity:Identity,ui:{rendererIdentity:{entryName:string},routerBindings:unknown,rendererProfile:unknown}}}} NativeOutput
 * @typedef {Pin & {text:string,attribution:{rootBuild:{command:string},commands:{appId:string,command:string}[],applicationSourceRevision?:string,projectDirectory?:string,rootCompletion?:unknown,shellAttempt?:{command:string}}}} BuildLog
 * @typedef {{priorRunLog:BuildLog,outputs:NativeOutput[],shellFinalization?:Descriptor}} CloudflareEvidence
 * @typedef {{schema:string,schemaVersion:number,generatedAt:string,mode:string,cursor:string,status:string,passed:boolean,error:string|null,
 * binding:ReturnType<typeof releaseBinding> & {profile:{id:string,version:number},runIdentity:string,applicationSourceRevision:string,runtimeIdentity:unknown},
 * reusedEvidence:{projectDirectory:string,applicationSourceRevision:string,priorRunLog:BuildLog,installedCohort:{expectedPackageCount:number,observedPackageCount:number,observedSourceNames:string[]},nodeOutputs:NativeOutput[],cloudflare?:CloudflareEvidence},
 * runtimeReports:Partial<Record<'node'|'workerd',Descriptor>>,runtimeOutputs:{workerd?:NativeOutput[]},results:{id:string,status:string,details?:{durationMs:number,command?:string,originalAggregateBuildSucceeded?:boolean}}[]}} Continuation
 */

const acceptanceContinuationSchema =
  'bleedingdev.ultramodern.release-acceptance-continuation';
const rendererManifestPaths = Object.freeze({
  node: 'renderer-build.json',
  cloudflare: 'server/renderer-build.json',
});
const continuationResultIds = Object.freeze([
  'topology',
  'module-federation',
  'api',
  'backend',
  ...runtimeAcceptanceDimensions.map(dimension => `node-${dimension}`),
  'cloudflare-build',
  ...runtimeAcceptanceDimensions.map(dimension => `workerd-${dimension}`),
  operationalIndependenceResultId,
]);

/**
 * @param {string} cursor
 */
function requiredContinuationResultIds(cursor) {
  assertCondition(
    ['source-node', 'source-workerd'].includes(cursor),
    'Unsupported acceptance continuation cursor',
  );
  return cursor === 'source-node'
    ? continuationResultIds
    : continuationResultIds.map(id =>
        id === 'cloudflare-build' ? 'cloudflare-output' : id,
      );
}

/**
 * @param {boolean} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assertCondition(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * @param {string|Buffer} bytes
 */
function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * @param {string} filePath
 * @param {string} label
 */
function readRegularFile(filePath, label) {
  const resolved = path.resolve(filePath);
  const stat = fs.lstatSync(resolved);
  assertCondition(
    stat.isFile() && !stat.isSymbolicLink(),
    `${label} must be an ordinary file: ${resolved}`,
  );
  const bytes = fs.readFileSync(resolved);
  return {
    path: resolved,
    byteLength: bytes.byteLength,
    sha256: digest(bytes),
    text: bytes.toString('utf8'),
  };
}

/**
 * @param {string} filePath
 * @param {string} label
 */
function readJson(filePath, label) {
  return JSON.parse(readRegularFile(filePath, label).text);
}

/**
 * @param {string} filePath
 * @param {string} provenance
 */
function readRuntimeReport(filePath, provenance) {
  return { ...readRegularFile(filePath, 'Runtime report'), provenance };
}

/**
 * @param {Descriptor|undefined} descriptor
 * @param {string} platform
 * @param {string} projectDirectory
 * @param {string[]} appIds
 */
function reportValue(descriptor, platform, projectDirectory, appIds) {
  assertCondition(
    descriptor !== undefined &&
      path.isAbsolute(descriptor.path) &&
      ['executed-here', 'external-report'].includes(descriptor.provenance) &&
      typeof descriptor.text === 'string' &&
      Buffer.byteLength(descriptor.text) === descriptor.byteLength &&
      digest(descriptor.text) === descriptor.sha256,
    `${platform} runtime report reference is invalid`,
  );
  /** @type {RuntimeReport} */
  const report = JSON.parse(descriptor.text);
  assertCondition(
    report.projectDir === projectDirectory &&
      report.mode === 'local' &&
      report.schemaVersion === 1 &&
      Array.isArray(report.results) &&
      isDeepStrictEqual(
        report.results.map(result => result.appId).sort(),
        [...appIds].sort(),
      ) &&
      report.results.every(
        result =>
          result.status === 'pass' &&
          Array.isArray(result.assertions) &&
          result.assertions.length > 0 &&
          result.assertions.every(assertion => assertion.status === 'pass'),
      ),
    `${platform} runtime report must prove all retained targets at the same project`,
  );
  return report;
}

/**
 * @param {Release} release
 */
function releaseBinding(release) {
  return {
    source: { ...release.source },
    release: { ...release.release },
    manifest: {
      sha256: release.manifestSha256,
      cohortDigest: release.cohortDigest,
      packageCount: release.packages.length,
    },
    artifacts: createReleaseArtifactBinding(release),
  };
}

/**
 * @param {ReturnType<typeof createReleaseArtifactBinding>} artifactBinding
 */
function createRuntimeArtifactBinding(artifactBinding) {
  return projectRuntimeArtifactBinding(artifactBinding);
}

/**
 * @param {NativeOutput[]|undefined} outputs
 * @param {string} applicationSourceRevision
 * @param {'node'|'cloudflare'} target
 */
function assertNativeOutputSnapshots(
  outputs,
  applicationSourceRevision,
  target,
) {
  const label = target === 'node' ? 'Node' : 'Cloudflare';
  assertCondition(
    Array.isArray(outputs) &&
      outputs.length === 11 &&
      new Set(outputs.map(output => output.appId)).size === 11,
    `Continuation must retain eleven distinct ${label} output contracts`,
  );
  for (const output of outputs) {
    const manifest = output.rendererManifest;
    const envelope = output.releaseEnvelope;
    assertCondition(
      typeof output.appId === 'string' &&
        typeof output.path === 'string' &&
        !path.isAbsolute(output.path) &&
        !output.path.split(/[\\/]/u).includes('..') &&
        output.directory === `.output/${target}` &&
        output.rendererManifestPath === rendererManifestPaths[target] &&
        manifest?.schema === 'ultramodern-renderer-build' &&
        manifest.version === 2 &&
        manifest.sourceRevision === applicationSourceRevision &&
        /^[a-f0-9]{64}$/u.test(manifest.buildId) &&
        Object.values(manifest.entries ?? {}).length > 0 &&
        Object.values(manifest.entries).every(
          identity =>
            identity.appId === output.appId &&
            identity.buildId === manifest.buildId,
        ) &&
        envelope?.schemaVersion ===
          MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION &&
        envelope.kind ===
          (output.appId === 'shell-super-app'
            ? SHELL_RELEASE_ENVELOPE_KIND
            : MICROVERTICAL_RELEASE_ENVELOPE_KIND) &&
        envelope.target === target &&
        envelope.identity?.sourceRevision === applicationSourceRevision &&
        envelope.identity?.buildMarker === manifest.buildId &&
        envelope.identity?.unitId === output.identity?.unitId &&
        envelope.identity?.releaseVersion === output.identity?.releaseVersion &&
        output.identity?.sourceRevision === applicationSourceRevision &&
        output.identity?.buildMarker === manifest.buildId,
      `${output.appId} retained ${label} output conflicts with finalized native identity`,
    );
    const ui = envelope.ui;
    assertCondition(
      ui &&
        isDeepStrictEqual(
          ui.rendererIdentity,
          manifest.entries[ui.rendererIdentity?.entryName],
        ) &&
        isDeepStrictEqual(ui.routerBindings, manifest.routerBindings) &&
        isDeepStrictEqual(ui.rendererProfile, {
          renderer: manifest.profile?.renderer,
          protocolVersion: manifest.profile?.protocolVersion,
          compiler: manifest.profile?.compiler,
          hydration: manifest.profile?.hydration,
          router: manifest.profile?.router,
        }),
      `${output.appId} ${label} renderer tuple differs from its native manifest`,
    );
  }
}

/**
 * @param {NativeOutput[]} outputs
 * @param {string} applicationSourceRevision
 */
function assertNodeOutputSnapshots(outputs, applicationSourceRevision) {
  return assertNativeOutputSnapshots(
    outputs,
    applicationSourceRevision,
    'node',
  );
}

/**
 * @param {RuntimeReport} report
 * @param {NativeOutput[]} outputs
 * @param {string} platform
 */
function assertReportOutputBinding(report, outputs, platform) {
  const label = platform === 'node' ? 'Node' : 'Workerd';
  for (const output of outputs) {
    const result = report.results.find(
      candidate => candidate.appId === output.appId,
    );
    assertCondition(
      report.targetRuntimes?.[output.appId] === platform &&
        ['ui-marker-html', 'browser-ui-marker', 'no-js-ssr-ui-marker'].every(
          type => {
            const assertions = result?.assertions.filter(
              assertion => assertion.type === type,
            );
            return (
              assertions?.length === 1 &&
              assertions[0]?.status === 'pass' &&
              assertions[0].actual === output.identity.buildMarker &&
              assertions[0].expected === output.identity.buildMarker
            );
          },
        ),
      `${output.appId} ${label} HTTP/browser evidence differs from its retained native output`,
    );
  }
}

/**
 * @param {NativeOutput[]} nodeOutputs
 * @param {NativeOutput[]} cloudflareOutputs
 */
function assertNativeTargetCoherence(nodeOutputs, cloudflareOutputs) {
  assertCondition(
    isDeepStrictEqual(
      nodeOutputs.map(output => output.appId).sort(),
      cloudflareOutputs.map(output => output.appId).sort(),
    ),
    'Native target outputs must cover the same apps',
  );
  for (const node of nodeOutputs) {
    const cloudflare = cloudflareOutputs.find(
      output => output.appId === node.appId,
    );
    assertCondition(
      cloudflare !== undefined &&
        cloudflare.path === node.path &&
        isDeepStrictEqual(
          releaseIdentityCoherence(node.identity),
          releaseIdentityCoherence(cloudflare.identity),
        ) &&
        isDeepStrictEqual(
          rendererReleaseCoherence(node.releaseEnvelope.ui),
          rendererReleaseCoherence(cloudflare.releaseEnvelope.ui),
        ),
      `${node.appId} Node and Cloudflare release/renderer coherence differs`,
    );
  }
}

/**
 * @param {string} projectDir
 * @param {{apps:{id:string,path:string}[]}} contract
 * @param {'node'|'cloudflare'} target
 * @param {string} applicationSourceRevision
 */
function captureNativeOutputs(
  projectDir,
  contract,
  target,
  applicationSourceRevision,
) {
  const directory = `.output/${target}`;
  const rendererManifestPath = rendererManifestPaths[target];
  const outputs = contract.apps.map(app => {
    const appRoot = path.join(projectDir, app.path);
    const ownerRequire = createRequire(path.join(appRoot, 'package.json'));
    const sdk = ownerRequire('@modern-js/ultramodern-app-tools');
    const source = readJson(
      path.join(appRoot, 'shared/ultramodern-build.json'),
      'Authored build contract',
    );
    const renderer = source.surfaces.ui.rendererIdentity.renderer;
    const outputRoot = path.join(appRoot, directory);
    const rendererManifest = sdk.validateRendererBuildManifest(
      readJson(
        path.join(outputRoot, rendererManifestPath),
        'Native renderer manifest',
      ),
      sdk.resolveRendererProfile(renderer),
    );
    const entryName = source.surfaces.ui.rendererIdentity.entryName;
    const identity = rendererManifest.entries[entryName];
    assertCondition(
      identity,
      `${app.id} native renderer primary entry is missing`,
    );
    const verified = readAndVerifyEnvelope(outputRoot, target, {
      expectedAppId: app.id,
      expectedRendererIdentity: identity,
      expectedRendererProfile: {
        renderer: rendererManifest.profile.renderer,
        protocolVersion: rendererManifest.profile.protocolVersion,
        compiler: rendererManifest.profile.compiler,
        hydration: rendererManifest.profile.hydration,
        router: rendererManifest.profile.router,
      },
    });
    assertCondition(
      Boolean(verified),
      `${app.id} native ${target} envelope is missing`,
    );
    const releaseEnvelope = readJson(
      path.join(outputRoot, 'release/microvertical-release-envelope.json'),
      'Native release envelope',
    );
    return {
      appId: app.id,
      path: app.path,
      directory,
      rendererManifestPath,
      identity: releaseEnvelope.identity,
      rendererManifest,
      releaseEnvelope,
    };
  });
  assertNativeOutputSnapshots(outputs, applicationSourceRevision, target);
  return outputs;
}

const shellFinalizationActions = Object.freeze([
  'createRunOptions',
  'createCli.init(deploy --skip-build --deploy-target cloudflare)',
  'emitFrameworkMicroVerticalReleaseEnvelope',
  'verifyBuildOutputReleaseEnvelope',
  'withDeployOutput',
  'createCloudflarePreset.writeOutput',
  'createCloudflarePreset.genEntry',
  'verifyCloudflareOutput',
  'verifyCloudflareReleaseEnvelopeStaging',
  'onBeforeExit',
  'createCli.dispose',
]);
const shellFinalizationModules = Object.freeze([
  'cloudflare/index',
  'cloudflare-output-verifier/index',
  'deploy-output/target',
  'release-envelope/framework-output',
]);

/**
 * @param {Continuation} record
 * @param {Release} release
 */
function assertShellFinalization(record, release) {
  const reused = record.reusedEvidence;
  const cloudflare = reused.cloudflare;
  const descriptor = cloudflare?.shellFinalization;
  assertCondition(
    cloudflare !== undefined &&
      descriptor?.provenance === 'external-report' &&
      path.isAbsolute(descriptor.path) &&
      typeof descriptor.text === 'string' &&
      Buffer.byteLength(descriptor.text) === descriptor.byteLength &&
      digest(descriptor.text) === descriptor.sha256,
    'Shell finalization report reference is invalid',
  );
  const result = JSON.parse(descriptor.text);
  const shell = record.runtimeOutputs.workerd?.find(
    output => output.appId === 'shell-super-app',
  );
  assertCondition(
    shell !== undefined && record.runtimeReports.node !== undefined,
    'Shell finalization requires shell and Node evidence',
  );
  const appDirectory = path.join(reused.projectDirectory, shell.path);
  const distDirectory = path.join(appDirectory, 'dist-cloudflare');
  const outputDirectory = path.join(appDirectory, '.output/cloudflare');
  assertCondition(
    result.schemaVersion === 1 &&
      result.kind === 'ultramodern-cloudflare-shell-finalization' &&
      result.status === 'pass' &&
      result.appId === shell.appId &&
      result.target === 'cloudflare' &&
      result.projectDirectory === reused.projectDirectory &&
      result.appDirectory === appDirectory &&
      result.distDirectory === distDirectory &&
      result.outputDirectory === outputDirectory &&
      result.originalBuildSucceeded === false &&
      result.compilerReplayed === false &&
      isDeepStrictEqual(result.identity, shell.identity) &&
      isDeepStrictEqual(result.inputCandidate, {
        sourceRevision: release.source.commit,
        cohortDigest: release.cohortDigest,
        manifestSha256: release.manifestSha256,
      }) &&
      path.isAbsolute(result.command?.executable) &&
      Array.isArray(result.command.argv) &&
      result.command.argv.every(
        /** @param {unknown} value */ value => typeof value === 'string',
      ) &&
      isDeepStrictEqual(result.command.nativeConfigurationArgv, [
        result.command.executable,
        'ultramodern',
        'deploy',
        '--skip-build',
        '--deploy-target',
        'cloudflare',
      ]) &&
      isDeepStrictEqual(result.command.actions, shellFinalizationActions),
    'Shell finalization differs from the candidate/native output or actual public stage contract',
  );
  const pins = result.descriptors;
  /** @type {Record<string,string>} */
  const expectedPaths = {
    priorNodeReport: record.runtimeReports.node.path,
    originalCloudflareLog: cloudflare.priorRunLog.path,
    rendererBuild: path.join(distDirectory, 'renderer-build.json'),
    sourceEnvelope: path.join(
      distDirectory,
      'release/microvertical-release-envelope.json',
    ),
    outputEnvelope: path.join(
      outputDirectory,
      'release/microvertical-release-envelope.json',
    ),
    workerManifest: path.join(
      outputDirectory,
      'server/modern-worker-manifest.json',
    ),
    workerEntry: path.join(outputDirectory, 'server/index.mjs'),
    wrangler: path.join(outputDirectory, 'wrangler.json'),
  };
  assertCondition(
    pins &&
      ['candidateManifest', ...Object.keys(expectedPaths)].every(key => {
        const pin = pins[key];
        return (
          pin &&
          path.isAbsolute(pin.path) &&
          Number.isSafeInteger(pin.byteLength) &&
          pin.byteLength > 0 &&
          /^[a-f0-9]{64}$/u.test(pin.sha256) &&
          (key === 'candidateManifest' || pin.path === expectedPaths[key])
        );
      }) &&
      pins.candidateManifest.sha256 === release.manifestSha256 &&
      /** @type {const} */ (['path', 'byteLength', 'sha256']).every(
        key =>
          pins.priorNodeReport[key] === record.runtimeReports.node?.[key] &&
          pins.originalCloudflareLog[key] === cloudflare.priorRunLog[key],
      ),
    'Shell finalization input/output descriptors differ from the genuine candidate/prior evidence',
  );
  assertCondition(
    result.stageOwner?.packageName === '@modern-js/app-tools-extensions' &&
      typeof result.stageOwner.version === 'string' &&
      result.stageOwner.version.length > 0 &&
      path.isAbsolute(result.stageOwner.packageDirectory) &&
      Array.isArray(result.stageOwner.modules) &&
      result.stageOwner.modules.length === shellFinalizationModules.length &&
      result.stageOwner.modules.every(
        /** @param {Pin} pin */ pin =>
          pin != null &&
          path.isAbsolute(pin.path) &&
          Number.isSafeInteger(pin.byteLength) &&
          pin.byteLength > 0 &&
          /^[a-f0-9]{64}$/u.test(pin.sha256),
      ) &&
      shellFinalizationModules.every(name =>
        result.stageOwner.modules.some(
          /** @param {Pin} pin */ pin =>
            pin.path ===
              path.join(
                result.stageOwner.packageDirectory,
                'dist/cjs',
                `${name}.js`,
              ) ||
            pin.path ===
              path.join(
                result.stageOwner.packageDirectory,
                'dist/esm-node',
                `${name}.mjs`,
              ),
        ),
      ) &&
      path.isAbsolute(result.configLoad?.configFile) &&
      Array.isArray(result.configLoad.plugins) &&
      ['cliEntry', 'pluginEntry'].every(
        key =>
          result.configLoad[key] &&
          path.isAbsolute(result.configLoad[key].path) &&
          /^[a-f0-9]{64}$/u.test(result.configLoad[key].sha256),
      ) &&
      result.cleanup?.nativeOnBeforeExit === 'fulfilled' &&
      result.cleanup.cliDisposed === true &&
      result.cleanup.environmentRestored === true &&
      result.cleanup.preservedCallerWork === true,
    'Shell finalization must record native configuration, owning modules, and successful cleanup',
  );
  return result;
}

/**
 * @param {Continuation} record
 * @param {{release:Release,runIdentity?:string,requirePassed?:boolean,expectedArtifactBinding?:unknown}} options
 */
function assertAcceptanceContinuation(
  record,
  { release, runIdentity, requirePassed = true, expectedArtifactBinding },
) {
  assertCondition(
    record?.schema === acceptanceContinuationSchema &&
      record.schemaVersion === 1 &&
      record.mode === 'source' &&
      ['source-node', 'source-workerd'].includes(record.cursor),
    'Unsupported acceptance continuation contract',
  );
  const expected = releaseBinding(release);
  /** @type {Record<string,unknown>} */
  const binding = record.binding;
  for (const [key, value] of Object.entries(expected)) {
    assertCondition(
      isDeepStrictEqual(binding?.[key], value),
      `Acceptance continuation ${key} differs from the current release`,
    );
  }
  if (expectedArtifactBinding !== undefined) {
    assertCondition(
      isDeepStrictEqual(record.binding.artifacts, expectedArtifactBinding),
      'Acceptance continuation artifact binding differs from its consumer',
    );
  }
  assertCondition(
    typeof record.binding.runIdentity === 'string' &&
      record.binding.runIdentity.trim() === record.binding.runIdentity &&
      record.binding.runIdentity.length >= 3 &&
      (runIdentity === undefined ||
        record.binding.runIdentity === runIdentity) &&
      record.binding.profile?.id === 'erp-10' &&
      record.binding.profile?.version === 1 &&
      /^[a-f0-9]{40}$/u.test(record.binding.applicationSourceRevision),
    'Acceptance continuation run/profile/application binding is invalid',
  );
  const reused = record.reusedEvidence;
  const installedCohort = reused?.installedCohort;
  const observedSourceNames = installedCohort?.observedSourceNames;
  const releaseSourceNames = new Set(
    release.packages.map(item => item.sourceName),
  );
  assertCondition(
    reused &&
      path.isAbsolute(reused.projectDirectory) &&
      reused.applicationSourceRevision ===
        record.binding.applicationSourceRevision &&
      reused.priorRunLog?.attribution?.applicationSourceRevision ===
        record.binding.applicationSourceRevision &&
      reused.priorRunLog?.attribution?.projectDirectory ===
        reused.projectDirectory &&
      reused.priorRunLog?.attribution?.commands?.length === 11 &&
      installedCohort?.expectedPackageCount === release.packages.length &&
      installedCohort.expectedPackageCount > 0 &&
      Number.isInteger(installedCohort.observedPackageCount) &&
      installedCohort.observedPackageCount > 0 &&
      installedCohort.observedPackageCount <=
        installedCohort.expectedPackageCount &&
      Array.isArray(observedSourceNames) &&
      observedSourceNames.length === installedCohort.observedPackageCount &&
      new Set(observedSourceNames).size === observedSourceNames.length &&
      observedSourceNames.every(sourceName =>
        releaseSourceNames.has(sourceName),
      ),
    'Acceptance continuation prior evidence attribution is incomplete',
  );
  assertNodeOutputSnapshots(
    reused.nodeOutputs,
    record.binding.applicationSourceRevision,
  );
  if (record.cursor === 'source-workerd') {
    const cloudflare = reused.cloudflare;
    assertCondition(
      cloudflare !== undefined,
      'Workerd continuation requires Cloudflare evidence',
    );
    const attribution = cloudflare.priorRunLog?.attribution;
    const completedBuild = attribution?.rootCompletion !== undefined;
    assertCondition(
      completedBuild
        ? attribution.commands?.length === 11 &&
            attribution.shellAttempt === undefined &&
            cloudflare.shellFinalization === undefined
        : attribution?.commands?.length === 10 &&
            Boolean(attribution.shellAttempt),
      'Workerd continuation must attribute the completed build or ten completed remotes and the failed shell attempt',
    );
    const priorCloudflare = cloudflare.priorRunLog;
    assertCondition(
      path.isAbsolute(priorCloudflare.path) &&
        typeof priorCloudflare.text === 'string' &&
        Buffer.byteLength(priorCloudflare.text) ===
          priorCloudflare.byteLength &&
        digest(priorCloudflare.text) === priorCloudflare.sha256 &&
        isDeepStrictEqual(
          parsePriorCloudflareBuildAttribution(priorCloudflare.text, {
            projectDir: reused.projectDirectory,
            applicationSourceRevision: record.binding.applicationSourceRevision,
            rootBuildScript: priorCloudflare.attribution.rootBuild.command,
            apps: reused.nodeOutputs.map(output => ({
              id: output.appId,
              path: output.path,
              kind: output.appId === 'shell-super-app' ? 'shell' : 'vertical',
              buildScript:
                output.appId === 'shell-super-app' && !completedBuild
                  ? priorCloudflare.attribution.shellAttempt?.command
                  : priorCloudflare.attribution.commands.find(
                      command => command.appId === output.appId,
                    )?.command,
            })),
          }),
          priorCloudflare.attribution,
        ),
      'Workerd continuation Cloudflare command attribution differs from original evidence',
    );
    assertCondition(
      isDeepStrictEqual(cloudflare.outputs, record.runtimeOutputs?.workerd),
      'Workerd reused Cloudflare outputs differ from verified target outputs',
    );
    assertCondition(
      record.results?.find(result => result.id === 'cloudflare-output')?.details
        ?.originalAggregateBuildSucceeded === completedBuild,
      'Workerd continuation aggregate build outcome differs from original command evidence',
    );
    if (!completedBuild) assertShellFinalization(record, release);
  }
  const prior = reused.priorRunLog;
  assertCondition(
    path.isAbsolute(prior.path) &&
      typeof prior.text === 'string' &&
      Buffer.byteLength(prior.text) === prior.byteLength &&
      digest(prior.text) === prior.sha256 &&
      isDeepStrictEqual(
        parsePriorNodeBuildAttribution(prior.text, {
          projectDir: reused.projectDirectory,
          applicationSourceRevision: record.binding.applicationSourceRevision,
          rootBuildScript: prior.attribution.rootBuild?.command,
          apps: reused.nodeOutputs.map(output => ({
            id: output.appId,
            path: output.path,
            kind: output.appId === 'shell-super-app' ? 'shell' : 'vertical',
            buildScript: prior.attribution.commands.find(
              command => command.appId === output.appId,
            )?.command,
          })),
        }),
        prior.attribution,
      ),
    'Acceptance continuation prior command attribution differs from original evidence',
  );
  assertCondition(
    Array.isArray(record.results) &&
      isDeepStrictEqual(
        record.results.map(result => result.id),
        requiredContinuationResultIds(record.cursor),
      ),
    'Continuation results must contain only its twenty remaining stages',
  );
  if (!requirePassed) return record;
  if (record.cursor === 'source-node') {
    assertCondition(
      record.results.find(result => result.id === 'cloudflare-build')?.details
        ?.command === `pnpm ${releaseBuildScripts['cloudflare-build']}`,
      'Continuation must prove pnpm cloudflare:build after Node acceptance',
    );
  }
  assertCondition(
    Array.isArray(record.runtimeOutputs?.workerd),
    'Continuation must retain eleven distinct Cloudflare output contracts',
  );
  assertNativeOutputSnapshots(
    record.runtimeOutputs.workerd,
    record.binding.applicationSourceRevision,
    'cloudflare',
  );
  assertNativeTargetCoherence(
    reused.nodeOutputs,
    record.runtimeOutputs.workerd,
  );
  assertCondition(
    record.status === 'passed' &&
      record.passed === true &&
      record.error === null &&
      record.results.every(
        result =>
          result.status === 'pass' &&
          result.details !== undefined &&
          Number.isFinite(result.details.durationMs) &&
          result.details.durationMs >= 0,
      ),
    'Acceptance continuation has incomplete or failed stages',
  );
  const appIds = reused.nodeOutputs.map(output => output.appId);
  const verticals = appIds.filter(appId => appId !== 'shell-super-app');
  const identities = new Map();
  for (const platform of /** @type {const} */ (['node', 'workerd'])) {
    const report = reportValue(
      record.runtimeReports?.[platform],
      platform,
      reused.projectDirectory,
      appIds,
    );
    const outputs =
      platform === 'node' ? reused.nodeOutputs : record.runtimeOutputs.workerd;
    assertReportOutputBinding(report, outputs, platform);
    for (const dimension of runtimeAcceptanceDimensions) {
      const result = record.results.find(
        candidate => candidate.id === `${platform}-${dimension}`,
      );
      const expectedDetails = assertRuntimeAcceptanceDimension(report, {
        applicationSourceRevision: record.binding.applicationSourceRevision,
        artifactBinding: createRuntimeArtifactBinding(record.binding.artifacts),
        dimension,
        mode: 'source',
        platform,
        verticals,
      });
      assertCondition(
        result?.details !== undefined,
        `${platform}-${dimension} is incomplete`,
      );
      const { durationMs: _durationMs, ...details } = result.details;
      assertCondition(
        isDeepStrictEqual(details, expectedDetails),
        `${platform}-${dimension} differs from its actual runtime report`,
      );
      if (dimension === 'release-identity') {
        assertCondition(
          'apps' in expectedDetails &&
            Array.isArray(expectedDetails.apps) &&
            expectedDetails.apps.every(app => {
              const output = outputs.find(
                candidate => candidate.appId === app.appId,
              );
              return (
                output !== undefined &&
                app.buildMarker === output.identity.buildMarker &&
                app.sourceRevision === output.identity.sourceRevision &&
                app.releaseVersion === output.identity.releaseVersion
              );
            }),
          `${platform} native release identity differs from its verified target outputs`,
        );
      }
      if (dimension === 'release-identity')
        identities.set(platform, expectedDetails);
    }
  }
  assertCondition(
    isDeepStrictEqual(
      record.binding.runtimeIdentity,
      runtimeIdentityBinding(identities.get('node'), identities.get('workerd')),
    ),
    'Continuation runtime identity binding differs from native proof',
  );
  const operational = assertOperationalIndependenceResultDetails(
    record.results.find(result => result.id === operationalIndependenceResultId)
      ?.details,
    'source',
  );
  assertCondition(
    operational.baselineRevision === record.binding.applicationSourceRevision,
    'Continuation operational C0 revision differs from the retained native builds',
  );
  return record;
}

/** @param {{receiptPath:string,receipt:Continuation,release:Release}} input */
function verifyAcceptanceContinuationOperationalEvidence({
  receiptPath,
  receipt,
  release,
}) {
  assertAcceptanceContinuation(receipt, {
    release,
    runIdentity: receipt.binding?.runIdentity,
  });
  return verifyAcceptanceReceiptOperationalEvidence(receipt, receiptPath);
}

/**
 * @param {string} projectDir
 * @param {NodeJS.ProcessEnv} environment = {}
 * @param {object} context = {}
 */
function readInstalledPolicyEnvironment(
  projectDir,
  environment = {},
  context = {},
) {
  return createAcceptedNodeProofEnvironment(projectDir, environment, context);
}

/** @param {{release:Release & Parameters<typeof import('./package-cohort.mjs').assertGeneratedCohort>[1] & {tools:{pnpm:string}},options:{projectName:string,verticals:string[]},outPath:string,runIdentity:string,workDir:string,storeDir?:string,priorRunLogPath:string,nodeReportPath?:string,cursor?:string,cloudflareRunLogPath?:string,shellFinalizationPath?:string,environment?:NodeJS.ProcessEnv,runImpl?:typeof run}} input */
async function runAcceptanceContinuation({
  release,
  options,
  outPath,
  runIdentity,
  workDir,
  storeDir,
  priorRunLogPath,
  nodeReportPath,
  cursor = 'source-node',
  cloudflareRunLogPath,
  shellFinalizationPath,
  environment = process.env,
  runImpl = run,
}) {
  assertReleaseAcceptanceProfile(options);
  const stat = fs.lstatSync(workDir);
  assertCondition(
    path.isAbsolute(workDir) &&
      stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      fs.realpathSync(workDir) === workDir &&
      (typeof process.getuid !== 'function' || stat.uid === process.getuid()),
    'Continuation requires an existing physical caller-owned work directory',
  );
  assertCondition(
    !fs.existsSync(outPath),
    'Continuation requires a fresh execution record path',
  );
  const projectDir = path.join(workDir, options.projectName);
  const applicationSourceRevision = assertCleanCommittedSource(projectDir);
  const { assertGeneratedCohort } = await import('./package-cohort.mjs');
  const installedCohort = assertGeneratedCohort(projectDir, release);
  const artifacts = readWorkspaceAcceptanceArtifacts(projectDir);
  const { contract } = readSmokeContract(projectDir);
  const nodeOutputs = captureNativeOutputs(
    projectDir,
    contract,
    'node',
    applicationSourceRevision,
  );
  const rootPackage = readJson(
    path.join(projectDir, 'package.json'),
    'Workspace manifest',
  );
  /** @param {keyof typeof releaseBuildScripts} stage */
  const buildAttribution = stage => ({
    projectDir,
    applicationSourceRevision,
    rootBuildScript: rootPackage.scripts[releaseBuildScripts[stage]],
    apps: artifacts.apps.map(app => ({
      id: app.id,
      path: app.path,
      kind: app.kind,
      buildScript: readJson(
        path.join(projectDir, app.path, 'package.json'),
        'App manifest',
      ).scripts[releaseBuildScripts[stage]],
    })),
  });
  const priorRunLog = readPriorNodeBuildAttribution(
    priorRunLogPath,
    buildAttribution('build'),
  );
  /** @type {Continuation} */
  const record = {
    schema: acceptanceContinuationSchema,
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    mode: 'source',
    cursor,
    status: 'running',
    passed: false,
    binding: {
      ...releaseBinding(release),
      profile: { id: 'erp-10', version: 1 },
      runIdentity,
      applicationSourceRevision,
      runtimeIdentity: null,
    },
    reusedEvidence: {
      projectDirectory: projectDir,
      applicationSourceRevision,
      priorRunLog,
      installedCohort,
      nodeOutputs,
    },
    runtimeReports: {},
    runtimeOutputs: {},
    results: requiredContinuationResultIds(cursor).map(id => ({
      id,
      status: 'pending',
    })),
    error: null,
  };
  const save = () => writeJsonFile(outPath, record);
  /** @param {string} id @param {()=>object} action */
  const stage = async (id, action) => {
    const start = performance.now();
    try {
      return await recordAcceptanceResult(record, id, async () => ({
        ...(await action()),
        durationMs: roundDurationMs(performance.now() - start),
      }));
    } finally {
      save();
    }
  };
  save();
  /** @type {{reason:unknown} | undefined} */
  let failure;
  try {
    const {
      createAcceptanceBuildEnv,
      createAcceptanceDeploymentEnv,
      createAcceptanceRuntimeContext,
      createOperationalIndependenceCommit,
      operationalIndependenceIds,
      requiredPnpmCommands,
    } = await import('./acceptance-profile.mjs');
    const { runBrowserSmoke } = await import('./browser-smoke.mjs');
    const runtime = createAcceptanceRuntimeContext({
      expectedPnpmVersion: release.tools?.pnpm,
      workDir,
      storeDir,
      environment,
      runImpl,
    });
    const artifactRoot = `${outPath}.runtime`;
    record.runtimeReports.node = readRuntimeReport(
      nodeReportPath ??
        path.join(
          repoRoot,
          '.modern/production-readiness/browser-smoke/source-node-summary.json',
        ),
      'external-report',
    );
    const nodeReport = reportValue(
      record.runtimeReports.node,
      'node',
      projectDir,
      nodeOutputs.map(output => output.appId),
    );
    assertReportOutputBinding(nodeReport, nodeOutputs, 'node');
    const portEnv = Object.fromEntries(
      contract.apps.map(app => {
        const result = nodeReport.results.find(
          candidate => candidate.appId === app.id,
        );
        assertCondition(
          result !== undefined,
          `${app.id} retained Node report is missing`,
        );
        const url = new URL(result.baseUrl);
        assertCondition(
          url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
            Number(url.port) > 0,
          `${app.id} retained Node report has no local target port`,
        );
        return [appPortEnv(app), url.port];
      }),
    );
    const deploymentEnv = createAcceptanceDeploymentEnv(contract, {
      ...readInstalledPolicyEnvironment(projectDir, runtime.env, {
        mode: 'source',
        release,
      }),
      ...portEnv,
    });
    await stage('topology', () =>
      assertTopologyAcceptance(artifacts, options.verticals),
    );
    await stage('module-federation', () =>
      assertModuleFederationAcceptance(artifacts, options.verticals),
    );
    await stage('api', () => assertApiAcceptance(artifacts, options.verticals));
    await stage('backend', () =>
      assertBackendAcceptance(artifacts, options.verticals),
    );
    const identityDetails = new Map();
    /** @param {string} platform @param {RuntimeReport} report */
    const recordRuntime = async (platform, report) => {
      for (const dimension of runtimeAcceptanceDimensions) {
        const details = await stage(`${platform}-${dimension}`, () =>
          assertRuntimeAcceptanceDimension(report, {
            applicationSourceRevision,
            artifactBinding: createRuntimeArtifactBinding(
              record.binding.artifacts,
            ),
            dimension,
            mode: 'source',
            platform,
            verticals: options.verticals,
          }),
        );
        if (dimension === 'release-identity')
          identityDetails.set(platform, details);
      }
    };
    await recordRuntime('node', nodeReport);
    assertCondition(
      identityDetails.get('node').apps.every(
        /** @param {Identity & {appId:string}} app */ app => {
          const output = nodeOutputs.find(
            candidate => candidate.appId === app.appId,
          );
          return (
            output !== undefined &&
            app.buildMarker === output.identity.buildMarker &&
            app.sourceRevision === output.identity.sourceRevision &&
            app.releaseVersion === output.identity.releaseVersion
          );
        },
      ),
      'Node native release identity differs from the reused deployment outputs',
    );
    assertCleanCommittedSource(projectDir, {
      expectedCommit: applicationSourceRevision,
    });
    if (cursor === 'source-node') {
      await stage('cloudflare-build', () => {
        const assertNodePreserved = captureNodeDeployment(
          projectDir,
          contract.apps,
        );
        runImpl('pnpm', requiredPnpmCommands.cloudflareBuild, {
          cwd: projectDir,
          env: createAcceptanceBuildEnv(deploymentEnv),
        });
        assertNodePreserved();
        record.runtimeOutputs.workerd = captureNativeOutputs(
          projectDir,
          contract,
          'cloudflare',
          applicationSourceRevision,
        );
        return { command: `pnpm ${releaseBuildScripts['cloudflare-build']}` };
      });
    } else {
      await stage('cloudflare-output', () => {
        const priorCloudflareRunLog = readPriorCloudflareBuildAttribution(
          cloudflareRunLogPath,
          buildAttribution('cloudflare-build'),
        );
        record.runtimeOutputs.workerd = captureNativeOutputs(
          projectDir,
          contract,
          'cloudflare',
          applicationSourceRevision,
        );
        record.reusedEvidence.cloudflare = {
          priorRunLog: priorCloudflareRunLog,
          outputs: record.runtimeOutputs.workerd,
        };
        const completedBuild =
          priorCloudflareRunLog.attribution.rootCompletion !== undefined;
        if (completedBuild) {
          assertCondition(
            shellFinalizationPath === undefined,
            'Completed Cloudflare build evidence must not claim separate shell finalization',
          );
        } else {
          assertCondition(
            typeof shellFinalizationPath === 'string',
            'Failed Cloudflare shell build requires separate public shell finalization',
          );
          record.reusedEvidence.cloudflare.shellFinalization =
            readRuntimeReport(shellFinalizationPath, 'external-report');
          const finalization = assertShellFinalization(record, release);
          for (const [key, pin] of [
            ...Object.entries(finalization.descriptors),
            ...Object.entries(finalization.stageOwner.modules),
          ]) {
            const actual = readRegularFile(
              pin.path,
              `Shell finalization ${key}`,
            );
            assertCondition(
              actual.byteLength === pin.byteLength &&
                actual.sha256 === pin.sha256,
              `Shell finalization ${key} bytes changed before continuation`,
            );
          }
        }
        return {
          target: 'cloudflare',
          appIds: contract.apps.map(app => app.id),
          originalAggregateBuildSucceeded: completedBuild,
        };
      });
    }
    assertCondition(
      record.runtimeOutputs.workerd !== undefined,
      'Missing Cloudflare outputs',
    );
    assertNativeTargetCoherence(nodeOutputs, record.runtimeOutputs.workerd);
    await runBrowserSmoke(projectDir, {
      ...runtimeAcceptanceInvocation('source', 'workerd'),
      artifactRoot,
      packageManagerEnv: deploymentEnv,
    });
    record.runtimeReports.workerd = readRuntimeReport(
      path.join(artifactRoot, 'source-workerd-summary.json'),
      'executed-here',
    );
    const workerdReport = reportValue(
      record.runtimeReports.workerd,
      'workerd',
      projectDir,
      nodeOutputs.map(output => output.appId),
    );
    assertReportOutputBinding(
      workerdReport,
      record.runtimeOutputs.workerd,
      'workerd',
    );
    await recordRuntime('workerd', workerdReport);
    record.binding.runtimeIdentity = runtimeIdentityBinding(
      identityDetails.get('node'),
      identityDetails.get('workerd'),
    );
    // Snapshot both verified C0 siblings before either operational proof rotates inventory to C1.
    await stage(operationalIndependenceResultId, async () => {
      /** @param {'node'|'cloudflare'} target */
      const baseline = target =>
        captureOperationalBaseline({
          workspace: projectDir,
          target,
          ids: operationalIndependenceIds,
          packageManagerEnv: deploymentEnv,
        });
      const nodeBaseline = baseline('node');
      const cloudflareBaseline = baseline('cloudflare');
      const transition = createOperationalIndependenceCommit(
        projectDir,
        applicationSourceRevision,
        deploymentEnv,
        runImpl,
      );
      const proofInput = {
        changedRef: transition.changedRevision,
        expectedApiValue: transition.mutations.apiResponse.value,
        expectedUiValue: transition.mutations.uiLocalization.value,
        packageManagerEnv: deploymentEnv,
      };
      const cloudflare = await proveOperationalTarget({
        baseline: cloudflareBaseline,
        ...proofInput,
      });
      const node = await proveOperationalTarget({
        baseline: nodeBaseline,
        ...proofInput,
      });
      const evidencePath = operationalIndependenceEvidencePath(outPath);
      return createOperationalIndependenceResultDetails({
        applicationSourceRevision,
        changedRevision: transition.changedRevision,
        evidence: assembleOperationalEvidence({
          node,
          cloudflare,
          out: evidencePath,
        }),
        evidencePath,
        expectedApiValue: transition.mutations.apiResponse.value,
        expectedChangedPaths: transition.changedPaths,
        expectedUiValue: transition.mutations.uiLocalization.value,
        mode: 'source',
      });
    });
  } catch (error) {
    failure = { reason: error };
  }
  finalizeAcceptanceReceipt(record, failure?.reason);
  if (failure === undefined) {
    try {
      assertAcceptanceContinuation(record, { release, runIdentity });
      verifyAcceptanceReceiptOperationalEvidence(record, outPath);
    } catch (error) {
      failure = { reason: error };
      record.status = 'failed';
      record.passed = false;
      record.error = error instanceof Error ? error.message : String(error);
    }
  }
  save();
  if (failure !== undefined) throw failure.reason;
  return record;
}

export {
  acceptanceContinuationSchema,
  assertAcceptanceContinuation,
  assertNodeOutputSnapshots,
  createRuntimeArtifactBinding,
  readInstalledPolicyEnvironment,
  reportValue,
  requiredContinuationResultIds,
  runAcceptanceContinuation,
  verifyAcceptanceContinuationOperationalEvidence,
};
