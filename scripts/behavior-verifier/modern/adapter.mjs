import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  discoverBrowserMutants,
  discoverMutants,
} from '../core/coverage-mutants.mjs';
import { readHitCount, realPath } from '../core/mutation-runtime.mjs';
import { gateError } from '../core/pipeline.mjs';
import { capture } from './browser-coverage.mjs';
import { checkControlBuild } from './builder-hook.mjs';
import { referencesApp } from './integration-scan.mjs';
import { collectBundled } from './node-coverage.mjs';
import { runTest } from './runner.mjs';
import { appendConfig, inspectTest } from './static-rules.mjs';
import {
  isSafeRelativePath,
  prepare,
  repo,
  resetApp,
  switchControl,
} from './workspace.mjs';

/**
 * @typedef {'node' | 'browser'} Runtime
 * @typedef {'on' | 'off'} Mode
 * @typedef {{appDir:string, testFile:string, fixtureRoot?:string, buildInRepo?:boolean, configFile?:string, testNamePattern?:string}} Modern
 * @typedef {{name:string, configAppend:string}} Variant
 * @typedef {{type:'configReplace', file?:string, from:string, to:string} | {type:'removeFile', file:string} | {type:'routeDiff', on:string, off:string} | {type:'none'}} Control
 * @typedef {{modern:Modern, runtime?:Runtime, control:Control, matrix?:Variant[], safety?:{ignoreUrls?:string[], allowErrors?:string[]}}} Binding
 * @typedef {{temp:string, app:string, snapshot:string, testRoot:string, target:string, testNamePattern?:string | undefined, configFile?:string | undefined, options:Awaited<ReturnType<typeof prepare>>['options']}} Workspace
 * @typedef {{id:string, targetRuntime?:Runtime, operator:string, filePath:string, start:number, end:number, line:number, offOnly?:boolean, statementBoundary?:boolean, before:string, after:string}} Mutant
 * @typedef {{detail:string, usedBrowser?:boolean}} GuardResult
 * @typedef {{passed:number, failed:number, output:string}} TestResult
 * @typedef {{type:Control['type'], supportsOffGate:boolean, supportsMutation:boolean, setMode:(mode:Mode)=>void, runOff:(ctx:Workspace, binding?:Binding)=>Promise<TestResult>}} ActiveControl
 * @typedef {{pageErrors:string[], failedRequests:string[], hydrationErrors:string[]}} Evidence
 * @typedef {{kind:keyof Evidence, message:string, rejectionId?:string, reason?:string, url?:string} | {kind:'rejectionHandled', rejectionId:string}} SafetyEvent
 * @typedef {{close():void, on(event:'error', listener:()=>void):void}} AppWatcher
 */

const preload = new URL('./mutator-preload.mjs', import.meta.url).href;
const coveragePreload = new URL('./coverage-preload.mjs', import.meta.url).href;
/** @param {string} file */
const read = file => readFileSync(file, 'utf8');
const mutationTimeouts = {
  BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS: '5000',
  BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS: '15000',
  BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS: '3000',
};
/** @param {{targetRuntime:Runtime} | (Mutant & {targetRuntime:Runtime, loadedFile:string, markerFile:string})} spec */
function mutationEnv(spec) {
  const { NODE_OPTIONS } = process.env;
  return {
    NODE_OPTIONS: [NODE_OPTIONS, `--import=${preload}`]
      .filter(Boolean)
      .join(' '),
    LAYER3_MUTATION_SPEC: JSON.stringify(spec),
  };
}

const modernKeys = [
  'appDir',
  'testFile',
  'fixtureRoot',
  'buildInRepo',
  'configFile',
  'testNamePattern',
];
const safetyKeys = ['ignoreUrls', 'allowErrors'];
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function plainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}
/**
 * @param {unknown} value
 * @param {string} label
 * @param {string[]} allowed
 * @returns {asserts value is Record<string, unknown>}
 */
function validateKeys(value, label, allowed) {
  assert.ok(plainObject(value), `Expected ${label} to be a plain object`);
  for (const key of Object.keys(value))
    assert.ok(allowed.includes(key), `Unknown ${label} key: ${key}`);
}
/**
 * @param {unknown} binding
 * @returns {asserts binding is Binding}
 */
export function validateBinding(binding) {
  assert.ok(plainObject(binding), 'Expected binding to be a plain object');
  for (const key of Object.keys(binding)) {
    const namespace = modernKeys.includes(key)
      ? 'modern'
      : safetyKeys.includes(key)
        ? 'safety'
        : null;
    if (namespace !== null)
      throw new Error(`Legacy top-level key: ${key}. Use ${namespace}.${key}`);
  }
  validateKeys(binding, 'top-level binding', [
    'runtime',
    'modern',
    'control',
    'safety',
    'matrix',
  ]);
  const { modern, safety, control, matrix = [], runtime = 'node' } = binding;
  validateKeys(modern, 'modern', modernKeys);
  const { buildInRepo, fixtureRoot, configFile, testNamePattern } = modern;
  for (const key of ['appDir', 'testFile'])
    assert.ok(
      isSafeRelativePath(modern[key]),
      `Expected modern.${key} to be a relative path`,
    );
  if (buildInRepo !== undefined)
    assert.equal(
      typeof buildInRepo,
      'boolean',
      'Expected modern.buildInRepo to be a boolean',
    );
  if (fixtureRoot !== undefined)
    assert.ok(isSafeRelativePath(fixtureRoot), 'Invalid modern.fixtureRoot');
  if (configFile !== undefined)
    assert.ok(isSafeRelativePath(configFile), 'Invalid modern.configFile');
  if (testNamePattern !== undefined) {
    assert.ok(
      typeof testNamePattern === 'string' && testNamePattern.length > 0,
      'Invalid modern.testNamePattern',
    );
    new RegExp(testNamePattern);
  }
  assert.ok(runtime === 'node' || runtime === 'browser', 'Unknown runtime');
  assert.ok(
    control !== null && typeof control === 'object' && 'type' in control,
    'Unknown control type',
  );
  const { type } = control;
  assert.ok(
    type === 'configReplace' ||
      type === 'removeFile' ||
      type === 'routeDiff' ||
      type === 'none',
    'Unknown control type',
  );
  /** @type {Record<string, unknown>} */
  const fields = control;
  const { file, from, to, on, off } = fields;
  if (type === 'configReplace') {
    assert.ok(
      isSafeRelativePath(file ?? configFile ?? 'modern.config.ts'),
      'Invalid control file path',
    );
    assert.ok(
      typeof from === 'string' &&
        from.length > 0 &&
        typeof to === 'string' &&
        to !== from,
      'Invalid control replacement',
    );
  }
  if (type === 'removeFile')
    assert.ok(isSafeRelativePath(file), 'Invalid removeFile path');
  if (type === 'routeDiff') {
    assert.ok(
      runtime === 'browser' &&
        [on, off].every(
          route => typeof route === 'string' && route.startsWith('/'),
        ),
      'Expected browser ON/OFF paths',
    );
    assert.notEqual(on, off, 'Expected different routes');
  }
  if (safety !== undefined) {
    validateKeys(safety, 'safety', safetyKeys);
    assert.ok(
      Object.keys(safety).length > 0,
      'Omit safety when no exceptions are configured',
    );
    for (const [key, patterns] of Object.entries(safety)) {
      assert.ok(
        Array.isArray(patterns) &&
          patterns.length > 0 &&
          patterns.every(p => typeof p === 'string' && p.length > 0),
        `Expected nonempty safety.${key} patterns`,
      );
    }
  }
  assert.ok(
    Array.isArray(matrix) &&
      matrix.every(entry => {
        if (!plainObject(entry)) return false;
        const { name, configAppend } = entry;
        return (
          typeof name === 'string' &&
          name.trim().length > 0 &&
          typeof configAppend === 'string' &&
          configAppend.trim().length > 0
        );
      }),
    'Invalid matrix entry',
  );
  assert.equal(
    new Set(matrix.map(e => e.name)).size,
    matrix.length,
    'Duplicate matrix variant',
  );
}

const packages = realPath(path.join(repo, 'packages')) + path.sep;
/** @param {string} file */
function inScope(file) {
  file = realPath(file);
  if (!/\.[cm]?jsx?$/.test(file) || !file.startsWith(packages)) return false;
  return !/(?:^|[/\\])(?:node_modules|__tests__|tests?)(?:[/\\])|\.(?:test|spec)\.[^.]+$/.test(
    path.relative(packages, file),
  );
}

/** @param {string} file */
export function readSafetyEvidence(file) {
  /** @type {SafetyEvent[]} */
  const events = read(file)
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  const handled = new Set(
    events.filter(e => e.kind === 'rejectionHandled').map(e => e.rejectionId),
  );
  /** @type {Evidence} */
  const evidence = { pageErrors: [], failedRequests: [], hydrationErrors: [] };
  for (const event of events) {
    if (event.kind === 'rejectionHandled') continue;
    const { kind, message, rejectionId, reason, url } = event;
    // A revocation annotates the original violation. It never removes it.
    evidence[kind].push(
      rejectionId !== undefined && rejectionId.length > 0
        ? `unhandledrejection: ${reason}（${handled.has(rejectionId) ? '随后已处理' : '截至观察结束仍未处理'}） @ ${url}`
        : message,
    );
  }
  return evidence;
}

/** @param {string} root */
function testFiles(root, { excludeFixtures = false } = {}) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} dir */
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const { name } = entry;
      const file = path.join(dir, name);
      if (entry.isDirectory()) {
        if (
          ['node_modules', '.output', '.vercel'].includes(name) ||
          name.startsWith('dist') ||
          name.startsWith('.isolated') ||
          (excludeFixtures && name === 'fixtures')
        )
          continue;
        visit(file);
      } else if (entry.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name))
        files.push(file);
    }
  }
  visit(root);
  return files;
}

/** @param {Modern} modern */
function sharedApp({ appDir, fixtureRoot = appDir, testFile }) {
  const app = path.resolve(repo, appDir);
  const fixture = path.resolve(repo, fixtureRoot);
  const bound = path.resolve(repo, testFile);
  /** @param {string} file */
  const consumesApp = file => file !== bound && referencesApp(file, app);
  return (
    testFiles(app).some(consumesApp) ||
    (fixture !== app &&
      testFiles(fixture, { excludeFixtures: true }).some(consumesApp))
  );
}

/** @param {string} file */
function fingerprint(file) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat === undefined
    ? undefined
    : `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** @param {string} app */
function snapshot(app) {
  /** @type {Map<string,string | undefined>} */
  const files = new Map();
  /** @param {string} relative */
  function visit(relative) {
    const dir = path.join(app, relative);
    const stamp = fingerprint(dir);
    if (stamp === undefined) return;
    files.set(relative, stamp);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(relative, entry.name);
      if (entry.name === 'node_modules') {
        for (const cache of ['.modern-js', '.cache'])
          visit(path.join(file, cache));
      } else if (entry.isDirectory()) visit(file);
      else files.set(file, fingerprint(path.join(app, file)));
    }
  }
  visit('');
  return files;
}

/**
 * @template T
 * @param {string} app
 * @param {Modern} modern
 * @param {()=>T} run
 * @param {(app:string, options:{recursive:true}, listener:import('node:fs').WatchListener<string>)=>AppWatcher} [watchApp]
 * @returns {Promise<Awaited<T>>}
 */
export async function guardSharedApp(app, modern, run, watchApp = watch) {
  if (!sharedApp(modern)) return await run();
  const before = snapshot(app);
  /** @type {Set<string>} */
  const changes = new Set();
  /** @type {AppWatcher | undefined} */
  let watcher;
  try {
    watcher = watchApp(app, { recursive: true }, (_, file) => {
      const relative = path.relative(app, path.resolve(app, file ?? ''));
      if (
        relative === '..' ||
        relative.startsWith('..' + path.sep) ||
        path.isAbsolute(relative)
      )
        return;
      const target = path.join(app, relative);
      // FSEvents can report the root by basename and replay pre-watch writes.
      if (relative === path.basename(app) && !existsSync(target)) return;
      const parts = relative.split(path.sep);
      const modules = parts.indexOf('node_modules');
      if (
        modules !== -1 &&
        !['.modern-js', '.cache'].includes(parts[modules + 1] ?? '')
      )
        return;
      if (before.has(relative)) {
        if (before.get(relative) === fingerprint(target)) return;
      } else if (!existsSync(target)) {
        // A transient write changes its parent. A replayed deletion does not.
        let parent = path.dirname(relative);
        while (parent !== '.' && !existsSync(path.join(app, parent)))
          parent = path.dirname(parent);
        if (parent === '.') parent = '';
        // Unrelated dependency changes cannot corroborate a missing cache entry.
        if (path.basename(parent) === 'node_modules') return;
        if (before.get(parent) === fingerprint(path.join(app, parent))) return;
      }
      changes.add(relative);
    });
    // Some platforms report unavailable watches asynchronously.
    watcher.on('error', () => watcher?.close());
  } catch {
    // Fall back to snapshots when recursive watching is unavailable.
  }
  /** @type {{ok:true, result:Awaited<T>} | {ok:false, error:unknown}} */
  let outcome;
  try {
    outcome = { ok: true, result: await run() };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    watcher?.close();
  }
  const after = snapshot(app);
  for (const file of [...before.keys(), ...after.keys()])
    if (before.get(file) !== after.get(file)) changes.add(file);
  if (changes.size > 0)
    throw gateError('SHARED_APP_MUTATION', {
      testFile: modern.testFile,
      appDir: modern.appDir,
      mutatedPaths: [...changes].slice(0, 20),
      ...(!outcome.ok && {
        baselineFailure: failureDetails(outcome.error),
      }),
    });
  if (!outcome.ok) throw outcome.error;
  return outcome.result;
}

/** @param {unknown} error */
function failureDetails(error) {
  const message =
    error !== null && typeof error === 'object' && 'message' in error
      ? error.message
      : String(error);
  const evidence =
    error !== null && typeof error === 'object' && 'evidence' in error
      ? error.evidence
      : undefined;
  return { message, evidence };
}

export class ModernHostAdapter {
  inspectionPassDetail =
    '0 internal coupling, 0 .skip, 0 mocks, 0 race anti-patterns';
  safetyNote = '（+ 全局零异常/零4xx5xx/零Hydration守卫）';
  validateBinding = validateBinding;
  /** @type {(temp:string, binding:Binding)=>Promise<Workspace>} */
  prepare = prepare;
  /** @type {(ctx:Workspace)=>void} */
  resetWorkspace = resetApp;

  /** @param {unknown} binding */
  getTargetLabel(binding) {
    if (!plainObject(binding)) return;
    const { modern } = binding;
    if (!plainObject(modern)) return;
    const { testFile } = modern;
    return typeof testFile === 'string' ? testFile : undefined;
  }
  /** @param {string} file */
  formatTargetFile(file) {
    return path.relative(repo, file);
  }
  /** @param {Binding} binding */
  inspectTest(binding) {
    const file = binding.modern.testFile;
    return inspectTest(file, read(path.resolve(repo, file)));
  }

  /**
   * @param {Workspace} ctx
   * @param {Binding} binding
   * @param {string} [variant]
   * @returns {Promise<GuardResult>}
   */
  async runGuarded(ctx, binding, variant) {
    if (variant !== undefined) return this.runWithSafety(ctx, {}, variant);
    const marker = path.join(ctx.temp, 'browser-used');
    writeFileSync(marker, '');
    const result = await guardSharedApp(ctx.app, binding.modern, () =>
      this.runWithSafety(ctx, { BEHAVIOR_BROWSER_USED_FILE: marker }),
    );
    return { ...result, usedBrowser: read(marker) === '1' };
  }

  /**
   * @param {Workspace} ctx
   * @param {Binding} binding
   * @param {GuardResult} [baseline]
   * @returns {Promise<{detail:string, skipped?:boolean}>}
   */
  async runTimingPerturbation(ctx, binding, baseline) {
    if (baseline?.usedBrowser !== true)
      return { skipped: true, detail: 'no browser used' };
    await this.resetWorkspace(ctx);
    try {
      return await this.runWithSafety(ctx, {
        BEHAVIOR_PERTURB_LATENCY_MS: '1200',
        BEHAVIOR_PERTURB_STAGGER_MS: '350',
        BEHAVIOR_PERTURB_CPU_RATE: '4',
      });
    } catch (error) {
      const { message, evidence } = failureDetails(error);
      throw gateError('TIMING_PERTURBATION_FAILED', {
        testFile: binding.modern.testFile,
        ...(typeof evidence === 'object' && evidence !== null
          ? evidence
          : { message }),
      });
    }
  }

  /**
   * @param {Workspace} ctx
   * @param {Record<string,string>} env
   * @param {string} [variant]
   */
  async runWithSafety(ctx, env, variant) {
    const safetyFile = path.join(ctx.temp, 'safety.json');
    writeFileSync(safetyFile, '');
    const { failed, passed, output } = await runTest(
      ctx.testRoot,
      ctx.target,
      { ...env, BEHAVIOR_SAFETY_FILE: safetyFile },
      ctx.testNamePattern,
    );
    const evidence = readSafetyEvidence(safetyFile);
    if (failed > 0 || Object.values(evidence).some(list => list.length > 0)) {
      throw gateError(
        variant !== undefined && variant.length > 0
          ? 'MATRIX_VARIANT_FAILED'
          : failed > 0
            ? 'BASELINE_FAILED'
            : 'IMPLICIT_SAFETY_VIOLATION',
        { ...evidence, variant, ...(failed > 0 ? { output } : {}) },
      );
    }
    return {
      detail: `${passed} passed, 0 page errors, 0 failed requests, 0 hydration errors`,
    };
  }

  /**
   * @param {Workspace} ctx
   * @param {Binding} binding
   * @returns {ActiveControl}
   */
  createControl(ctx, { control, modern }) {
    const { type } = control;
    return {
      type,
      supportsOffGate: type === 'configReplace' || type === 'removeFile',
      supportsMutation: type !== 'none',
      setMode: switchControl(ctx.app, control, modern.configFile),
      runOff: ctx => runTest(ctx.testRoot, ctx.target, {}, ctx.testNamePattern),
    };
  }

  /**
   * @param {Workspace} ctx
   * @param {Binding} binding
   * @param {ActiveControl} control
   * @returns {Promise<Mutant[]>}
   */
  async discoverMutants(ctx, binding, control) {
    const { temp, app, options, testRoot, target, testNamePattern } = ctx;
    const browser = binding.runtime === 'browser';
    /** @type {Record<Mode, ReturnType<typeof collectBundled> | Awaited<ReturnType<typeof capture>>>} */
    const entries = { on: [], off: [] };
    /** @type {Mode[]} */
    const modes = ['on', 'off'];
    for (const mode of modes) {
      resetApp(ctx);
      control.setMode(mode);
      const dir = path.join(temp, mode);
      mkdirSync(dir);
      /** @type {Record<string,string> & {NODE_OPTIONS:string, BEHAVIOR_BUILD_LOG_DIR?:string}} */
      const env = browser
        ? {
            ...mutationEnv({ targetRuntime: 'browser' }),
            BEHAVIOR_BROWSER_COVERAGE_DIR: dir,
          }
        : {
            ...mutationEnv({ targetRuntime: 'node' }),
            NODE_V8_COVERAGE: dir,
          };
      if (!browser || mode === 'off')
        env.NODE_OPTIONS += ` --import=${coveragePreload}`;
      if (mode === 'off') env.BEHAVIOR_BUILD_LOG_DIR = dir;
      try {
        if (binding.control.type === 'routeDiff') {
          entries[mode] = await capture(
            app,
            binding.control[mode],
            env,
            options,
          );
          continue;
        }
        const { failed, output } = await runTest(
          testRoot,
          target,
          env,
          testNamePattern,
        );
        if (mode === 'on') assert.equal(failed, 0, output);
      } finally {
        if (mode === 'off') checkControlBuild(dir, binding);
      }
      if (browser) {
        entries[mode] = readdirSync(dir)
          .filter(name => name.endsWith('.json'))
          .flatMap(name => JSON.parse(read(path.join(dir, name))));
        if (entries[mode].length === 0)
          throw gateError('MUTATION_RUN_FAILED', {
            testFile: binding.modern.testFile,
            mode,
            message: `No browser coverage was flushed in ${mode.toUpperCase()} mode. Ensure the test closes Puppeteer pages/browser in finally or afterAll.`,
          });
      } else {
        // The next reset/build may replace the bundle at exactly the same path.
        entries[mode] = collectBundled(dir, ctx, inScope);
      }
    }
    const scope = { rootDir: repo, inScope };
    return browser
      ? discoverBrowserMutants(entries.on, entries.off, scope)
      : discoverMutants(path.join(temp, 'on'), path.join(temp, 'off'), {
          ...scope,
          bundledOn: entries.on,
          bundledOff: entries.off,
        });
  }

  /**
   * @param {Workspace} slot
   * @param {Binding} binding
   * @param {Mutant} mutant
   * @param {number} index
   * @returns {Promise<{failed:number, loaded:boolean, hitCount:number}>}
   */
  async runMutant(slot, binding, mutant, index) {
    const markerFile = path.join(slot.temp, `mutant-${index}.hits`);
    const loadedFile = path.join(slot.temp, `mutant-${index}.loaded`);
    const { failed } = await runTest(
      slot.testRoot,
      slot.target,
      {
        ...mutationEnv({
          ...mutant,
          targetRuntime: mutant.targetRuntime ?? binding.runtime ?? 'node',
          loadedFile,
          markerFile,
        }),
        ...mutationTimeouts,
      },
      slot.testNamePattern,
      true,
    );
    return {
      failed,
      loaded: existsSync(loadedFile),
      hitCount: readHitCount(markerFile, mutant.id),
    };
  }

  /**
   * @param {Workspace} ctx
   * @param {Binding} binding
   * @param {Variant} entry
   */
  applyMatrixVariant(ctx, { modern }, entry) {
    const config = path.join(ctx.app, modern.configFile ?? 'modern.config.ts');
    writeFileSync(config, appendConfig(read(config), entry.configAppend));
  }
}
