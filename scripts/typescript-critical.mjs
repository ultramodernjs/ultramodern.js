#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import nativeCompilerConfig from '../packages/toolkit/ultramodern-create/templates/tsconfig.base.json' with {
  type: 'json',
};

/** @type {Pick<typeof import('../packages/solutions/app-tools-extensions/src/build-config/build-environment.ts'), 'resolveEffectTsgoCompiler'>} */
const { resolveEffectTsgoCompiler } = await import(
  import.meta.resolve('@modern-js/app-tools-extensions/config')
);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configListPath = join(repoRoot, 'scripts/typescript-critical.txt');
const tsgoBin = resolveEffectTsgoCompiler({ from: import.meta.url });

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

if (!existsSync(tsgoBin)) {
  console.error(
    `effect-tsgo compiler not found at ${tsgoBin}. Run pnpm install or set EFFECT_TSGO_BIN.`,
  );
  process.exit(1);
}

const configs = readFileSync(configListPath, 'utf8')
  .split('\n')
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('#'));

const failures = [];
/** @type {string[]} */
const tempConfigs = [];
const cpuCount = Math.max(
  1,
  typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length,
);

/**
 * @param {string} value
 * @param {string} label
 */
function parsePositiveInt(value, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.error(`${label} must be a positive integer.`);
    process.exit(1);
  }
  return parsed;
}

/**
 * @param {string[]} names
 * @param {number} fallback
 */
function envPositiveInt(names, fallback) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value !== undefined && value !== '') {
      return parsePositiveInt(value, name);
    }
  }
  return fallback;
}

const jobs = Math.min(
  configs.length,
  envPositiveInt(
    ['MODERN_TSGO_CRITICAL_JOBS', 'ULTRAMODERN_TSGO_JOBS'],
    Math.min(4, Math.max(1, Math.floor(cpuCount / 2))),
  ),
);
const checkers = envPositiveInt(
  ['ULTRAMODERN_TSGO_CHECKERS', 'TSGO_CHECKERS'],
  Math.min(4, Math.max(1, Math.floor(cpuCount / jobs))),
);

/**
 * @param {string} config
 * @param {number} index
 */
function createStrictConfig(config, index) {
  const configPath = join(repoRoot, config);
  const tempConfig = join(
    dirname(configPath),
    `.tsgo-effect-strict.${process.pid}.${index}.json`,
  );
  tempConfigs.push(tempConfig);
  writeFileSync(
    tempConfig,
    `${JSON.stringify(
      {
        extends: `./${basename(configPath)}`,
        compilerOptions: createCriticalCompilerOptions(config),
      },
      null,
      2,
    )}\n`,
  );
  return tempConfig;
}

/**
 * @param {string} config
 * @param {number} index
 * @returns {Promise<{ config: string, durationMs: number, output: string, status: number | null }>}
 */
function runTsgoConfig(config, index) {
  const started = performance.now();
  const strictConfig = createStrictConfig(config, index);
  return new Promise(resolve => {
    const child = spawn(
      tsgoBin,
      [
        '--noEmit',
        '--pretty',
        'false',
        '--checkers',
        String(checkers),
        '-p',
        strictConfig,
      ],
      {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    /** @type {Buffer[]} */
    const stdout = [];
    /** @type {Buffer[]} */
    const stderr = [];

    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', error => {
      resolve({
        config,
        durationMs: Math.round(performance.now() - started),
        output: error.stack || error.message,
        status: 1,
      });
    });
    child.on('close', status => {
      resolve({
        config,
        durationMs: Math.round(performance.now() - started),
        output: Buffer.concat([...stdout, ...stderr])
          .toString()
          .trim(),
        status,
      });
    });
  });
}

async function runCriticalChecks() {
  /** @type {Awaited<ReturnType<typeof runTsgoConfig>>[]} */
  const results = [];
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < configs.length) {
      const index = nextIndex;
      nextIndex += 1;
      const config = configs[index];
      if (config === undefined) throw new Error(`Missing config at ${index}`);
      results[index] = await runTsgoConfig(config, index);
    }
  }

  console.log(
    `effect-tsgo validation running: ${configs.length} config(s), ${jobs} job(s), ${checkers} checker(s) per config`,
  );
  await Promise.all(Array.from({ length: jobs }, () => worker()));

  for (const result of results) {
    if (result.status === 0) {
      console.log(`PASS ${result.config} (${result.durationMs}ms)`);
      continue;
    }

    console.error(`FAIL ${result.config} (${result.durationMs}ms)`);
    if (result.output !== '') {
      console.error(result.output);
    }
    failures.push(result.config);
  }
}

if (import.meta.main) {
  try {
    await runCriticalChecks();
  } finally {
    for (const tempConfig of tempConfigs) {
      rmSync(tempConfig, { force: true });
    }
  }

  if (failures.length > 0) {
    console.error(
      `effect-tsgo validation failed: ${failures.length} config(s)`,
    );
    process.exit(1);
  }

  console.log(`effect-tsgo validation passed: ${configs.length} config(s)`);
}
