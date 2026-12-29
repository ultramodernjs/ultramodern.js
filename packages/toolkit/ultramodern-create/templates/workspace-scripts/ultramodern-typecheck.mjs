#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism, constants as osConstants } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resolveEffectTsgoCompiler,
  resolveNativeCompilerEnvironment,
} from '@modern-js/app-tools-extensions/config';

const args = process.argv.slice(2);
const root = process.env['ULTRAMODERN_WORKSPACE_ROOT'];
const workspaceRoot = root !== undefined && root !== ''
  ? resolve(root)
  : join(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} message @returns {never} */
function fail(message) {
  console.error(message);
  process.exit(1);
}

function readArgs() {
  /** @type {string | undefined} */
  let buildTarget;
  let projectTarget;
  let emit = false;
  const passthrough = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const next = args[index + 1];

    if (arg === '--') {
      passthrough.push(...args.slice(index + 1));
      break;
    }

    if (arg === '--build' || arg === '-b') {
      buildTarget = next !== undefined && next !== '' && !next.startsWith('-') ? next : 'tsconfig.json';
      if (buildTarget === next) {
        index += 1;
      }
      continue;
    }

    if (arg === '--project' || arg === '-p') {
      if (next === undefined || next === '' || next.startsWith('-')) {
        fail(`${arg} requires a tsconfig path.`);
      }
      projectTarget = next;
      index += 1;
      continue;
    }

    if (arg === '--emit') {
      emit = true;
      continue;
    }

    passthrough.push(arg);
  }

  if (buildTarget !== undefined && projectTarget !== undefined) {
    fail('Choose either --build or --project, not both.');
  }
  if (buildTarget !== undefined && emit) {
    fail('--emit is only supported with project mode.');
  }

  return {
    mode: buildTarget !== undefined ? 'build' : 'project',
    target: buildTarget ?? projectTarget ?? 'tsconfig.json',
    emit,
    passthrough,
  };
}

// Measured on a 27-project workspace on 10 cores, with identical diagnostics:
// the tsrs fast preset alone used about 20% less memory, and 8 checkers per
// project then cut check time by about 20% at the original peak memory.
// tsrs builds 4 projects at once, so more checkers oversubscribe the cores.
// Small machines keep tsrs's own 4.
// The fast preset is on by default; resolveNativeCompilerEnvironment owns it.
/** @type {{checkers: 'auto', builders: undefined}} */
const TYPECHECK_DEFAULTS = { checkers: 'auto', builders: undefined };
const AUTO_BUILD_CHECKERS = { min: 4, max: 8, reservedCores: 2 };
const TYPECHECK_CONFIG_KEYS = ['fast', 'checkers', 'builders'];

/**
 * @param {unknown} value
 * @param {string} source
 * @param {{allowAuto: boolean}} options
 */
function parseCount(value, source, { allowAuto }) {
  if (value === undefined || (allowAuto && value === 'auto')) return value;
  const count = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  if (typeof count === 'number' && Number.isInteger(count) && count > 0) return count;
  fail(
    `${source} must be a positive integer${allowAuto ? ' or "auto"' : ''}, received ${JSON.stringify(value)}.`,
  );
}

// The workspace root package.json owns project defaults:
// { "ultramodern": { "typecheck": { "fast": true, "checkers": "auto", "builders": 4 } } }
function readProjectTypecheckConfig() {
  const manifestPath = join(workspaceRoot, 'package.json');
  /** @type {{ultramodern?: {typecheck?: unknown}} | null} */
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    fail(`Cannot read typecheck settings from ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const config = manifest?.ultramodern?.typecheck;
  if (config === undefined) return {};
  const source = `${manifestPath} "ultramodern.typecheck"`;
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    fail(`${source} must be an object.`);
  }
  const unknown = Object.keys(config).filter(key => !TYPECHECK_CONFIG_KEYS.includes(key));
  if (unknown.length > 0) {
    fail(`${source} has unknown settings: ${unknown.join(', ')}. Use ${TYPECHECK_CONFIG_KEYS.join(', ')}.`);
  }
  return {
    checkers: parseCount('checkers' in config ? config.checkers : undefined, `${source}.checkers`, { allowAuto: true }),
    builders: parseCount('builders' in config ? config.builders : undefined, `${source}.builders`, { allowAuto: false }),
  };
}

/** @param {string} name */
function nonEmptyEnvironment(name) {
  const value = process.env[name]?.trim();
  return value === '' ? undefined : value;
}

// Precedence: compiler flags passed to this command, then environment
// variables, then the project's package.json, then the measured defaults.
function resolveTypecheckSettings() {
  const project = readProjectTypecheckConfig();
  return {
    checkers:
      parseCount(nonEmptyEnvironment('ULTRAMODERN_TYPECHECK_CHECKERS'), 'ULTRAMODERN_TYPECHECK_CHECKERS', {
        allowAuto: true,
      }) ??
      project.checkers ??
      TYPECHECK_DEFAULTS.checkers,
    builders:
      parseCount(nonEmptyEnvironment('ULTRAMODERN_TYPECHECK_BUILDERS'), 'ULTRAMODERN_TYPECHECK_BUILDERS', {
        allowAuto: false,
      }) ??
      project.builders ??
      TYPECHECK_DEFAULTS.builders,
  };
}

function autoBuildCheckers() {
  const { min, max, reservedCores } = AUTO_BUILD_CHECKERS;
  return Math.min(max, Math.max(min, availableParallelism() - reservedCores));
}

/** @param {string[]} passthrough @param {string} flag */
function hasFlag(passthrough, flag) {
  return passthrough.some(arg => arg === flag || arg.startsWith(`${flag}=`));
}

/**
 * @param {string} mode
 * @param {string[]} passthrough
 * @param {ReturnType<typeof resolveTypecheckSettings>} settings
 */
function performanceArgs(mode, passthrough, settings) {
  const performance = [];
  // "auto" leaves project mode to the fast preset, which sizes checkers per
  // program. Build mode otherwise keeps 4 checkers per project.
  const checkers =
    settings.checkers === 'auto'
      ? mode === 'build'
        ? autoBuildCheckers()
        : undefined
      : settings.checkers;
  if (checkers !== undefined && !hasFlag(passthrough, '--checkers') && !hasFlag(passthrough, '--singleThreaded')) {
    performance.push('--checkers', String(checkers));
  }
  if (mode === 'build' && settings.builders !== undefined && !hasFlag(passthrough, '--builders')) {
    performance.push('--builders', String(settings.builders));
  }
  return performance;
}

const parsed = readArgs();
const settings = resolveTypecheckSettings();
// Match the build checker profile so it reuses the references prepared here.
let compilerEnvironment;
try {
  compilerEnvironment = resolveNativeCompilerEnvironment(workspaceRoot);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
const tsgoBin = resolveEffectTsgoCompiler({
  from: pathToFileURL(join(workspaceRoot, 'package.json')),
});
const performance = performanceArgs(parsed.mode, parsed.passthrough, settings);

const tsgoArgs =
  parsed.mode === 'build'
    ? [
        '--build',
        parsed.target,
        '--pretty',
        'false',
        '--stopBuildOnErrors',
        ...performance,
        ...parsed.passthrough,
      ]
    : [
        '--project',
        parsed.target,
        ...(parsed.emit ? [] : ['--noEmit']),
        '--pretty',
        'false',
        ...performance,
        ...parsed.passthrough,
      ];

const result = spawnSync(tsgoBin, tsgoArgs, {
  stdio: 'inherit',
  env: compilerEnvironment,
});

if (result.error !== undefined) {
  throw result.error;
}

process.exit(
  result.status ??
    (result.signal !== null ? 128 + osConstants.signals[result.signal] : 1),
);
