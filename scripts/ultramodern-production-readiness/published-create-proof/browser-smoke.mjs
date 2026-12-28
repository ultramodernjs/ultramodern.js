import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  boundCombinedLogTail,
  boundFailureEvidence,
  formatFailureWithLogEvidence,
} from '../browser-smoke/log-tail.mjs';
import {
  browserSmokePlaywrightPackage,
  browserSmokeScript,
  readJsonFile,
  repoRoot,
} from './constants.mjs';
import { run } from './process.mjs';

function playwrightRuntimeDir() {
  const digest = crypto
    .createHash('sha256')
    .update(browserSmokePlaywrightPackage)
    .digest('hex')
    .slice(0, 12);
  return path.join(os.tmpdir(), `ultramodern-browser-smoke-${digest}`);
}

function ensureBrowserSmokeRuntime() {
  const runtimeDir = playwrightRuntimeDir();
  const packageJsonPath = path.join(
    runtimeDir,
    'node_modules/playwright/package.json',
  );
  if (fs.existsSync(packageJsonPath)) {
    return runtimeDir;
  }

  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(runtimeDir, 'package.json'),
    `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n`,
  );
  run(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      browserSmokePlaywrightPackage,
    ],
    { cwd: runtimeDir },
  );
  return runtimeDir;
}

/**
 * @typedef {Record<string, string | undefined>} Environment
 * @typedef {Record<string, unknown>} Fields
 * @param {string} runtimeDir
 * @param {Environment} [packageManagerEnv]
 */
function createBrowserSmokeEnvironment(runtimeDir, packageManagerEnv = {}) {
  return {
    ...packageManagerEnv,
    // Acceptance installs the generated workspace with CI=true. Keep pnpm's
    // install-mode defaults identical when the smoke runner starts package
    // scripts, including enableGlobalVirtualStore on pnpm 11.
    CI: 'true',
    MODERN_CREATE_ULTRAMODERN_FRAMEWORK_VERSION: undefined,
    // Exact-artifact acceptance must load plugin-bff from the generated
    // workspace cohort, never from the repository that launched acceptance.
    ULTRAMODERN_CREATE_BIN: undefined,
    ULTRAMODERN_BROWSER_SMOKE_PLAYWRIGHT_ROOT: runtimeDir,
    // Acceptance proves builds without a Zephyr account or upload side effect.
    ZE_CI_TOKEN: undefined,
  };
}

const sensitiveFailureKeyPattern =
  /(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|authorization|cookie)/iu;

/** @param {unknown} value @returns {value is Fields} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @param {number} [space] */
function serializeFailureValue(value, space) {
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(
    value,
    (key, nestedValue) =>
      sensitiveFailureKeyPattern.test(key) ? '[REDACTED]' : nestedValue,
    space,
  );
}

/** @param {unknown} value @param {number} [maxChars] */
function boundFailureDetail(value, maxChars) {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return value;
  }
  return boundFailureEvidence(serializeFailureValue(value), maxChars);
}

/** @param {Fields} details */
function createBrowserSmokeFailureDetails(details) {
  /** @type {Fields} */
  const boundedDetails = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) {
      continue;
    }
    if (sensitiveFailureKeyPattern.test(key)) {
      boundedDetails[key] = '[REDACTED]';
    } else if (key === 'logTail') {
      boundedDetails[key] = boundCombinedLogTail(value);
    } else if (key === 'apiResponse' && isRecord(value)) {
      const { status, url, body } = value;
      boundedDetails[key] = {
        status: boundFailureDetail(status),
        url: boundFailureDetail(url),
        ...(body === undefined
          ? {}
          : { body: boundFailureDetail(body, 2_048) }),
      };
    } else {
      boundedDetails[key] = boundFailureDetail(value);
    }
  }
  return boundedDetails;
}

/** @param {Fields} details */
function createBrowserSmokeFailureEvidence(details) {
  /** @type {Fields} */
  const evidence = {};
  for (const key of ['appId', 'phase', 'apiPrefix', 'currentUrl']) {
    if (details[key] !== undefined) {
      evidence[key] = details[key];
    }
  }
  const { apiResponse } = details;
  if (isRecord(apiResponse)) {
    const { status, url, body } = apiResponse;
    Object.assign(evidence, {
      apiResponse: {
        status,
        url,
        ...(body === undefined
          ? {}
          : {
              body: boundFailureEvidence(serializeFailureValue(body), 2_048),
            }),
      },
    });
  }
  for (const key of [
    'cause',
    'consoleMessages',
    'pageErrors',
    'failedResponses',
    'exitCode',
    'signal',
    'reportPath',
  ]) {
    if (details[key] !== undefined) {
      evidence[key] = details[key];
    }
  }
  return serializeFailureValue(evidence, 2);
}

/**
 * @param {string} projectDir
 * @param {{mode: string, artifactMode?: string, artifactRoot?: string, packageManagerEnv?: Environment, platform?: string, requirePublicUrls?: boolean, shellRuntime?: string}} options
 * @param {{ensureBrowserSmokeRuntimeImpl?: () => string, readJsonFileImpl?: (file: string) => unknown, runImpl?: (command: string, args: string[], options: {env: Environment}) => void}} [dependencies]
 */
function runBrowserSmoke(
  projectDir,
  {
    artifactMode,
    artifactRoot = '.modern/production-readiness/browser-smoke',
    mode,
    packageManagerEnv,
    platform,
    requirePublicUrls = false,
    shellRuntime,
  },
  {
    ensureBrowserSmokeRuntimeImpl = ensureBrowserSmokeRuntime,
    readJsonFileImpl = readJsonFile,
    runImpl = run,
  } = {},
) {
  const releaseAcceptanceMode = artifactMode ?? mode;
  const executionMode = ['source', 'published'].includes(mode) ? 'local' : mode;
  const runtimePlatform =
    platform ??
    shellRuntime ??
    (executionMode === 'local' ? 'workerd' : 'public');
  const artifactKey = `${releaseAcceptanceMode}-${runtimePlatform}`;
  const artifactDir = path.join(artifactRoot, artifactKey);
  const out = path.join(artifactRoot, `${artifactKey}-summary.json`);
  const runtimeDir = ensureBrowserSmokeRuntimeImpl();
  const args = [
    browserSmokeScript,
    '--project-dir',
    projectDir,
    '--artifact-dir',
    artifactDir,
    '--out',
    out,
    '--mode',
    executionMode,
  ];

  if (['source', 'published'].includes(releaseAcceptanceMode)) {
    args.push(
      '--artifact-mode',
      releaseAcceptanceMode,
      '--platform',
      runtimePlatform,
    );
  }

  if (executionMode === 'local') {
    args.push('--shell-runtime', shellRuntime ?? platform ?? 'workerd');
  }

  if (requirePublicUrls) {
    args.push('--require-public-urls');
  }

  const reportPath = path.resolve(repoRoot, out);
  fs.rmSync(reportPath, { force: true });
  try {
    runImpl('node', args, {
      env: createBrowserSmokeEnvironment(runtimeDir, packageManagerEnv),
    });
  } catch (cause) {
    if (!fs.existsSync(reportPath) && readJsonFileImpl === readJsonFile) {
      throw cause;
    }
    const report = readJsonFileImpl(reportPath);
    const { error: headline, errorDetails } = isRecord(report) ? report : {};
    const details = createBrowserSmokeFailureDetails({
      ...(isRecord(errorDetails) ? errorDetails : {}),
      reportPath,
    });
    const message =
      typeof headline === 'string' && headline !== ''
        ? headline
        : cause instanceof Error
          ? cause.message
          : String(cause);
    const error = new Error(
      formatFailureWithLogEvidence(message, {
        ...details,
        failureEvidence: createBrowserSmokeFailureEvidence(details),
      }),
      { cause },
    );
    error.name = 'BrowserSmokeAcceptanceError';
    throw Object.assign(error, { details });
  }
  const report = readJsonFileImpl(reportPath);
  const { artifactDir: reportedDir } = isRecord(report) ? report : {};
  if (
    !isRecord(report) ||
    typeof reportedDir !== 'string' ||
    reportedDir === ''
  ) {
    throw new Error(
      `Missing browser smoke artifact directory in ${reportPath}`,
    );
  }
  return {
    ...report,
    artifactDir: reportedDir,
    ...(['source', 'published'].includes(releaseAcceptanceMode)
      ? { artifactMode: releaseAcceptanceMode, platform: runtimePlatform }
      : {}),
  };
}

export {
  createBrowserSmokeEnvironment,
  createBrowserSmokeFailureDetails,
  ensureBrowserSmokeRuntime,
  runBrowserSmoke,
};
