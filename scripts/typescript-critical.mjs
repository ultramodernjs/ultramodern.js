#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  getBuildConfigEnvironment,
  resolveEffectTsgoCompiler,
} from '@modern-js/app-tools-extensions/config';
import nativeCompilerConfig from '../packages/toolkit/ultramodern-create/templates/tsconfig.base.json' with {
  type: 'json',
};

const repoRoot = resolve(import.meta.dirname, '..');
const configListPath = join(repoRoot, 'scripts/typescript-critical.txt');

// These native framework entrypoints implement Promise-based host APIs and read
// constants replaced by the package build. Recommending an Effect migration for
// those contracts is not a correctness check. Consumer configs, and any newly
// added config, retain the complete strict Effect profile by default.
const nativeFrameworkConfigs = new Set([
  'packages/runtime/plugin-tanstack/tsconfig.tsgo.json',
  'packages/runtime/plugin-runtime/tsconfig.tsgo.json',
]);

/** @param {string} config */
export function createCriticalCompilerOptions(config) {
  const nativeEffectPlugin = nativeCompilerConfig.compilerOptions.plugins[0];
  if (nativeEffectPlugin === undefined) {
    throw new Error('Missing native Effect compiler plugin.');
  }
  const diagnosticSeverity = { ...nativeEffectPlugin.diagnosticSeverity };
  if (nativeFrameworkConfigs.has(config)) {
    diagnosticSeverity.asyncFunction = 'off';
    diagnosticSeverity.processEnv = 'off';
  }

  return {
    plugins: [
      {
        ...nativeEffectPlugin,
        diagnosticSeverity,
      },
    ],
  };
}

/**
 * @param {string[]} names
 * @param {number} fallback
 */
function envPositiveInt(names, fallback) {
  for (const name of names) {
    const value = getBuildConfigEnvironment(name)?.trim();
    if (value === undefined || value === '') continue;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return `${name} must be a positive integer.`;
    }
    return parsed;
  }
  return fallback;
}

/**
 * @param {string} config
 * @param {number} descriptor
 */
function writeStrictConfig(config, descriptor) {
  try {
    const overlay = {
      extends: `./${basename(config)}`,
      compilerOptions: createCriticalCompilerOptions(config),
    };
    writeFileSync(descriptor, `${JSON.stringify(overlay, null, 2)}\n`);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * @param {string} compiler
 * @param {string} strictConfig
 * @param {string} checkers
 */
function runTsgoConfig(compiler, strictConfig, checkers) {
  const child = spawn(
    compiler,
    [
      '--noEmit',
      '--pretty',
      'false',
      '--checkers',
      checkers,
      '-p',
      strictConfig,
    ],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  /** @type {Buffer[]} */
  const stdout = [];
  /** @type {Buffer[]} */
  const stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  return once(child, 'close').then(
    () => ({
      status: child.exitCode,
      output: Buffer.concat([...stdout, ...stderr])
        .toString()
        .trim(),
    }),
    (/** @type {Error} */ error) => ({
      status: 1,
      output: error.stack || error.message,
    }),
  );
}

async function runCriticalChecks() {
  const compiler = resolveEffectTsgoCompiler({ from: import.meta.url });
  if (!existsSync(compiler)) {
    return `effect-tsgo compiler not found at ${compiler}. Run pnpm install or set EFFECT_TSGO_BIN.`;
  }
  const configs = readFileSync(configListPath, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  const cpuCount = os.availableParallelism();
  const requestedJobs = envPositiveInt(
    ['MODERN_TSGO_CRITICAL_JOBS', 'ULTRAMODERN_TSGO_JOBS'],
    Math.min(4, Math.max(1, Math.floor(cpuCount / 2))),
  );
  if (typeof requestedJobs === 'string') return requestedJobs;
  const jobs = Math.min(configs.length, requestedJobs);
  const requestedCheckers = envPositiveInt(
    ['ULTRAMODERN_TSGO_CHECKERS', 'TSGO_CHECKERS'],
    Math.min(4, Math.max(1, Math.floor(cpuCount / jobs))),
  );
  if (typeof requestedCheckers === 'string') return requestedCheckers;
  const checkers = String(requestedCheckers);

  /** @type {{ config: string, durationMs: number, output: string, status: number | null }[]} */
  const results = [];
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < configs.length) {
      const index = nextIndex++;
      const config = configs[index];
      if (config === undefined) throw new Error(`Missing config at ${index}`);
      const started = performance.now();
      const strictConfig = join(
        repoRoot,
        dirname(config),
        `.tsgo-effect-strict.${process.pid}.${index}.json`,
      );
      const descriptor = openSync(strictConfig, 'wx');
      try {
        writeStrictConfig(config, descriptor);
        const result = await runTsgoConfig(compiler, strictConfig, checkers);
        results[index] = {
          ...result,
          config,
          durationMs: Math.round(performance.now() - started),
        };
      } finally {
        rmSync(strictConfig, { force: true });
      }
    }
  }

  process.stdout.write(
    `effect-tsgo validation running: ${configs.length} config(s), ${jobs} job(s), ${checkers} checker(s) per config\n`,
  );
  // Each worker removes its own overlay after the compiler closes. Let all
  // active compilers finish even when another worker fails to create its file.
  const workers = await Promise.allSettled(
    Array.from({ length: jobs }, worker),
  );
  for (const result of workers) {
    if (result.status === 'rejected') throw result.reason;
  }

  let failures = 0;
  for (const { config, durationMs, status, output } of results) {
    if (status === 0) {
      process.stdout.write(`PASS ${config} (${durationMs}ms)\n`);
    } else {
      failures++;
      process.stderr.write(
        `FAIL ${config} (${durationMs}ms)\n${output === '' ? '' : `${output}\n`}`,
      );
    }
  }
  if (failures > 0)
    return `effect-tsgo validation failed: ${failures} config(s)`;
  process.stdout.write(
    `effect-tsgo validation passed: ${configs.length} config(s)\n`,
  );
  return undefined;
}

if (import.meta.main) {
  const failure = await runCriticalChecks();
  if (failure !== undefined) {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
  }
}
