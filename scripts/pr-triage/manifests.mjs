import { posix } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { git } from './git.mjs';
import { defaultRules, matches } from './rules.mjs';
import { commandLiterals, prebundled } from './source.mjs';
/**
 * @import {Tree, ChangedFile, Manifest} from './git.mjs'
 * @import {Rules} from './rules.mjs'
 * @typedef {{dir:string, pkg:string|undefined, key:string}} MissingScript
 */
export const allowlist = defaultRules.paths.integrationAllowlist;
/** @param {unknown} a @param {unknown} b */
const unionKeys = (a, b) =>
  new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
/** @param {unknown} value @returns {value is string[]} */
function isAllowlist(value) {
  return (
    Array.isArray(value) &&
    value.every(k => typeof k === 'string') &&
    new Set(value).size === value.length
  );
}
/** @param {string} a @param {string} b */
export function allowlistDelta(a, b) {
  /** @type {unknown} */
  const old = a === '' ? [] : JSON.parse(a);
  /** @type {unknown} */
  const next = b === '' ? [] : JSON.parse(b);
  if (!isAllowlist(old) || !isAllowlist(next))
    throw new Error('集成目录清单格式错误');
  const removed = old.filter(k => !next.includes(k));
  return {
    removed,
    only:
      a !== '' &&
      b !== '' &&
      removed.length > 0 &&
      equal(
        old.filter(k => next.includes(k)),
        next,
      ),
  };
}
/** @param {string} path @param {boolean} onlyRemoval */
export function controlPath(path, onlyRemoval, config = defaultRules) {
  const { paths } = config;
  return (
    matches(path, paths.controls) &&
    !matches(path, paths.controlExcludes) &&
    !(onlyRemoval && matches(path, paths.integrationAllowlist))
  );
}

/** @param {string} key @param {Manifest} before @param {Manifest} after */
export function fieldChanged(key, before, after) {
  return key === 'exports'
    ? JSON.stringify(before[key]) !== JSON.stringify(after[key])
    : !equal(before[key], after[key]);
}

/** @param {unknown} group @param {string} key @returns {unknown} */
function dependency(group, key) {
  return group == null ? undefined : Reflect.get(Object(group), key);
}

/** @param {Manifest} before @param {Manifest} after @param {Rules} config */
function rootContractChanges(before, after, config) {
  const group = config.packages.rootVersionGroup;
  const fields = [...unionKeys(before, after)].filter(
    key => key !== group && fieldChanged(key, before, after),
  );
  const previous = before[group] ?? {};
  const next = after[group] ?? {};
  const versionRange = new RegExp(config.detectors.rootVersionRegex);
  const versionOnly = [...unionKeys(previous, next)].every(name => {
    const a = dependency(previous, name),
      b = dependency(next, name);
    return (
      a === b ||
      [a, b].every(v => typeof v === 'string' && versionRange.test(v))
    );
  });
  if (
    !versionOnly ||
    !equal(Object.keys(previous).sort(), Object.keys(next).sort()) ||
    Object.hasOwn(before, group) !== Object.hasOwn(after, group)
  )
    fields.push(group);
  return fields;
}

/** @param {Pick<Tree,'manifest'|'published'|'read'>} base @param {Pick<Tree,'manifest'|'published'|'read'>} head @param {Pick<ChangedFile,'path'>[]} files */
export function manifestDelta(base, head, files, config = defaultRules) {
  const prebundle = config.paths.prebundleConstant;
  const { contractFields, depGroups, coreDependencies } = config.packages;
  const preset = new Set([
    ...prebundled(base.read(prebundle)),
    ...prebundled(head.read(prebundle)),
  ]);
  /** @param {string} name */
  const isCore = name => preset.has(name) || matches(name, coreDependencies);
  /** @type {Set<string>} */
  const targets = new Set();
  /** @type {Set<string>} */
  const targetDirs = new Set();
  const contracts = [],
    missing = [],
    invalid = [];
  for (const { path } of files.filter(f =>
    matches(f.path, config.paths.packageFiles),
  )) {
    const dir = posix.dirname(path);
    /** @type {Manifest} */
    let a;
    /** @type {Manifest} */
    let b;
    try {
      a = base.manifest(dir) ?? {};
      b = head.manifest(dir) ?? {};
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      invalid.push(path);
      continue;
    }
    if (dir === '.') {
      const keys = rootContractChanges(a, b, config);
      if (keys.length > 0) contracts.push(`${path}：${keys.join('、')}`);
    } else if (base.published(dir) || head.published(dir)) {
      const changed = contractFields.filter(k => fieldChanged(k, a, b));
      if (changed.length > 0) contracts.push(`${path}：${changed.join('、')}`);
    }
    const { scripts: oldScripts } = a;
    const { scripts: newScripts } = b;
    for (const key of Object.keys(oldScripts ?? {}))
      if (!Object.hasOwn(newScripts ?? {}, key))
        missing.push({ dir, pkg: a.name, key });
    for (const group of depGroups)
      for (const name of unionKeys(a[group], b[group])) {
        if (equal(dependency(a[group], name), dependency(b[group], name)))
          continue;
        targetDirs.add(dir);
        targets.add(name);
      }
  }
  const checkDrift = targets.size > 0 && ![...targets].some(isCore);
  /** @param {string} dir */
  const implicitPackage = dir =>
    (base.published(dir) || head.published(dir)) &&
    equal(
      base.manifest(dir)?.[config.packages.implicitGroup],
      head.manifest(dir)?.[config.packages.implicitGroup],
    );
  return {
    targets,
    targetDirs,
    isCore,
    checkDrift,
    contracts,
    missing,
    implicitPackage,
    implicitGroup: config.packages.implicitGroup,
    invalid,
  };
}

/** @param {string} line @param {string} file @param {MissingScript[]} missing */
export function scriptCalls(line, file, missing, config = defaultRules) {
  const calls = [];
  /** @type {string[]} */
  let command = [];
  const commands = [command];
  const cwd = matches(file, config.paths.packageFiles)
    ? posix.dirname(file)
    : '.';
  // Keep quoted words together. In particular, echoing a command is not a call.
  for (const [word] of line.matchAll(
    /"(?:\\.|[^"\\])*"|'[^']*'|&&|\|\||[;&|]|[^\s"';&|]+/g,
  )) {
    if (word.startsWith('#')) break;
    if (/^[;&|]+$/.test(word)) {
      command = [];
      commands.push(command);
    } else command.push(word.replace(/^(['"])(.*)\1$/, '$2'));
  }
  for (const words of commands) {
    while (
      words[0] !== undefined &&
      /^(?:\w+=|(?:exec|then|do|if|env)$)/.test(words[0])
    )
      words.shift();
    const [bin, mode, selector, run, key] = words;
    if (
      bin === undefined ||
      mode === undefined ||
      !Object.hasOwn(config.detectors.packageCommands, bin)
    )
      continue;
    const runner = config.detectors.packageCommands[bin];
    if (
      runner === undefined ||
      !(runner.package.includes(mode) || runner.directory.includes(mode))
    )
      continue;
    if (selector === undefined || selector === '') continue;
    for (const item of missing) {
      if (item.key !== (run === 'run' ? key : run)) continue;
      if (
        runner.directory.includes(mode)
          ? posix.join(cwd, selector).replace(/\/$/, '') === item.dir
          : selector === item.pkg
      )
        calls.push(item);
    }
  }
  return calls;
}

/** @param {Tree} head @param {MissingScript[]} missing */
export function brokenScripts(head, missing, config = defaultRules) {
  if (missing.length === 0) return [];
  let candidates;
  try {
    candidates = git(
      'grep',
      '-Ilz',
      '-E',
      `(${Object.keys(config.detectors.packageCommands).join('|')})[[:space:]]`,
      head.rev,
      '--',
      ...config.paths.commandRoots,
      ...Array.from(head.paths.keys()).filter(p =>
        matches(p, config.paths.packageFiles),
      ),
    )
      .split('\0')
      .filter(Boolean)
      .map(s => s.slice(head.rev.length + 1));
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      error.status === 1
    )
      return [];
    throw error;
  }
  /** @type {(MissingScript & {code:'broken-script',file:string,line:number})[]} */
  const alerts = [];
  for (const file of candidates) {
    if (matches(file, config.paths.commandExcludes)) continue;
    const text = head.read(file);
    /** @param {string} cmd @param {number} line */
    const collect = (cmd, line) => {
      for (const item of scriptCalls(cmd, file, missing, config))
        alerts.push({ code: 'broken-script', file, line, ...item });
    };
    if (
      matches(file, config.paths.packageFiles) ||
      matches(file, config.paths.sourceFiles)
    ) {
      for (const { cmd, line } of commandLiterals(text, file, config))
        collect(cmd, line);
      continue;
    }
    let runIndent = -1;
    for (const [i, line] of text.split('\n').entries()) {
      let content = line;
      if (matches(file, config.paths.workflows)) {
        const indent = line.length - line.trimStart().length,
          run = /^(\s*(?:-\s*)?)run:\s*(.*)$/.exec(line);
        if (run !== null && run[1] !== undefined && run[2] !== undefined) {
          runIndent = /^[|>]/.test(run[2]) ? run[1].length : -1;
          content = run[2];
        } else if (line.trim() !== '' && indent <= runIndent) runIndent = -1;
        if (run === null && runIndent < 0) continue;
      }
      collect(content.trim().replace(/^(['"])(.*)\1$/, '$2'), i + 1);
    }
  }
  return alerts;
}
