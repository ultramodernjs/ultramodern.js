import { posix } from 'node:path';
import { changes, git, hunks, resolve, tree } from './git.mjs';
import { packageImpact, workspaceOwner } from './graph.mjs';
import {
  deduplicated,
  lockAlerts,
  lockIndex,
  retiredKey,
  retirementOnly,
} from './lock.mjs';
import {
  allowlistDelta,
  brokenScripts,
  controlPath,
  manifestDelta,
} from './manifests.mjs';
import { matchPrimitive } from './primitives.mjs';

import { defaultRules, definition, loadRules, matches } from './rules.mjs';
import {
  inspectCode,
  introduced,
  proseOnly,
  publicEntries,
} from './source.mjs';

/**
 * @typedef {import('./git.mjs').Tree} Tree
 * @typedef {import('./git.mjs').ChangedFile} ChangedFile
 * @typedef {import('./rules.mjs').Rules} Rules
 * @typedef {import('./rules.mjs').Tier} Tier
 * @typedef {(path:string) => import('./git.mjs').HunkRanges} RangesFor
 * @typedef {ReturnType<typeof packageImpact>} Impact
 * @typedef {ReturnType<typeof deduplicated>} Dedupe
 * @typedef {ReturnType<typeof inspectCode>['symbols']} Symbols
 * @typedef {{path:string, before:Symbols, after:Symbols, entries:string[]}} Source
 * @typedef {NonNullable<ReturnType<typeof matchPrimitive>>} Variables
 * @typedef {{standard?:boolean,blocks?:Dedupe,budget?:ReturnType<typeof testBudget>,retired?:string[],path?:string,source?:Source,testAssertions?:number,vars?:Variables}} Evidence
 * @typedef {Evidence & {id:string,title:string}} Decision
 * @typedef {ReturnType<typeof brokenScripts>[number] | import('./lock.mjs').LockAlert | {code:'retired-importer',dir:string,line:number}} Detection
 * @typedef {(Detection & {severity:import('./rules.mjs').Severity,ruleId?:never,vars?:never}) | {code:string,severity:import('./rules.mjs').Severity,ruleId:string,vars:Variables}} Alert
 * @typedef {ReturnType<typeof analyze>} Analysis
 */

/** @param {string} path @param {Rules} config */
function testArea(path, { paths }) {
  return (
    !matches(path, paths.excluded) &&
    (matches(path, paths.testRoots) ||
      (matches(path, paths.packages) &&
        (matches(path, paths.testFiles) ||
          matches(path, paths.packageTestDirs))))
  );
}

/**
 * @param {Tree} head
 * @param {ChangedFile[]} files
 * @param {string[]} removed
 * @param {Rules} config
 */
function retirements(head, files, removed, config) {
  const dirs = new Set(
    removed.map(k => posix.join(config.paths.integrationRoot, k)),
  );
  const candidates = new Set();
  for (const f of files)
    if (f.status === 'D' && testArea(f.path, config)) {
      for (
        let d = posix.dirname(f.path);
        d !== '.' && testArea(`${d}/`, config);
        d = posix.dirname(d)
      )
        candidates.add(d);
    }
  for (const dir of candidates)
    if (
      !head.paths.has(dir) &&
      ![...head.paths.keys()].some(p => p.startsWith(`${dir}/`))
    )
      dirs.add(dir);
  return dirs;
}

/**
 * @param {Tree} base
 * @param {Tree} head
 * @param {string} path
 * @param {RangesFor} rangesFor
 * @param {Rules} config
 */
function inspectChange(base, head, path, rangesFor, config) {
  const ranges = rangesFor(path);
  return {
    before: inspectCode(base.read(path), path, ranges.before, config),
    after: inspectCode(head.read(path), path, ranges.after, config),
  };
}

/**
 * @param {Tree} base
 * @param {Tree} head
 * @param {ChangedFile[]} files
 * @param {RangesFor} rangesFor
 * @param {Rules} config
 */
function testBudget(base, head, files, rangesFor, config) {
  /** @type {{deleted:number,added:number,removed:number,skips:string[]}} */
  const budget = { deleted: 0, added: 0, removed: 0, skips: [] };
  for (const { path, status } of files) {
    if (!matches(path, config.paths.sourceFiles)) continue;
    const { before, after } = inspectChange(
      base,
      head,
      path,
      rangesFor,
      config,
    );
    if (status === 'D' && matches(path, config.paths.testFiles))
      budget.deleted++;
    budget.added += after.assertions;
    budget.removed += before.assertions;
    budget.skips.push(...introduced(before.skips, after.skips));
  }
  return budget;
}

/**
 * @param {Tree} base
 * @param {Tree} head
 * @param {ChangedFile} note
 * @param {string|undefined} packageName
 * @param {string} allowedBump
 */
function isPackagePatch(base, head, note, packageName, allowedBump) {
  const text = head.read(note.path);
  const front = text.match(/^---\r?\n([^\n]+)\r?\n---(?:\r?\n|$)/)?.[1];
  const entry = front?.match(/^['"]?([^'"\s:]+)['"]?:\s*(\w+)\s*$/);
  return (
    entry != null &&
    entry[2] === allowedBump &&
    entry[1] === packageName &&
    (note.status !== 'M' ||
      base.read(note.path).split(/^---\s*$/m)[1] === text.split(/^---\s*$/m)[1])
  );
}

/**
 * @param {Tree} base
 * @param {Tree} head
 * @param {ChangedFile[]} files
 * @param {Impact} impact
 * @param {RangesFor} rangesFor
 * @param {Rules} config
 * @param {import('./rules.mjs').LeafParams} params
 * @returns {(Evidence & {id?:string}) | undefined}
 */
function leafPackage(base, head, files, impact, rangesFor, config, params) {
  if (!impact.complete || impact.changed.size !== 1) return;
  const [dir] = impact.changed;
  if (dir === undefined || matches(dir, config.packages.coreEntries)) return;
  const src = files.filter(
    f =>
      !testArea(f.path, config) &&
      matches(posix.relative(dir, f.path), config.paths.packageSources) &&
      matches(f.path, config.paths.sourceFiles),
  );
  if (
    src.length === 0 ||
    src.length > params.maxSrcFiles ||
    src.reduce((n, f) => n + f.added + f.removed, 0) > params.maxChangedLines
  )
    return;
  const tests = files.filter(
    f =>
      matches(f.path, config.paths.testFiles) &&
      [base, head].every(
        t => !t.paths.has(f.path) || workspaceOwner(t, f.path) === dir,
      ),
  );
  const notes = files.filter(f => matches(f.path, config.paths.changesetFiles));
  if (
    tests.length > params.maxTestFiles ||
    notes.length > params.maxChangesets ||
    files.length !== src.length + tests.length + notes.length
  )
    return;
  const manifest = head.manifest(dir) ?? base.manifest(dir);
  if (
    manifest == null ||
    !notes.every(note =>
      isPackagePatch(base, head, note, manifest.name, params.allowedBump),
    )
  )
    return;
  /** @type {Source[]} */
  const sources = [];
  for (const { path } of src) {
    const { before, after } = inspectChange(
      base,
      head,
      path,
      rangesFor,
      config,
    );
    if (introduced(before.dangers, after.dangers).length > 0) return;
    sources.push({
      path,
      before: before.symbols,
      after: after.symbols,
      entries: publicEntries(manifest, path.slice(dir.length + 1)),
    });
  }
  let testAssertions = 0,
    dangerous = false;
  for (const { path } of tests) {
    const { before, after } = inspectChange(
      base,
      head,
      path,
      rangesFor,
      config,
    );
    if (
      introduced(before.assertionCalls, after.assertionCalls).length === 0 ||
      introduced(before.skips, after.skips).length > 0 ||
      !after.imports.some(id =>
        sources.some(s =>
          id.startsWith('.')
            ? [
                s.path,
                s.path.slice(0, -posix.extname(s.path).length),
                s.path.replace(/\/index\.[^/]+$/, ''),
              ].includes(posix.join(posix.dirname(path), id))
            : s.entries.some(e => {
                if (manifest.name === undefined)
                  throw new TypeError('Expected package name');
                return posix.join(manifest.name, e) === id;
              }),
        ),
      )
    )
      return;
    testAssertions += after.assertions;
    dangerous ||= introduced(before.dangers, after.dangers).length > 0;
  }
  const [source] = sources;
  if (source === undefined) return;
  const evidence = { source, testAssertions };
  if (impact.reachablePackages.some(pkg => pkg.dir !== dir))
    return { id: 'leaf-has-dependents', standard: true, ...evidence };
  return dangerous ? undefined : evidence;
}

/**
 * @param {Tree} base
 * @param {Tree} head
 * @param {ChangedFile[]} files
 * @param {{only:boolean,retired:string[],dedupe:Dedupe,cleanLock?:boolean,deps:{invalid:string[]},impact:Impact}} context
 * @param {RangesFor} rangesFor
 * @param {Rules} config
 * @returns {Decision | undefined}
 */
export function lowRule(
  base,
  head,
  files,
  { only, retired, dedupe, cleanLock, deps, impact },
  rangesFor = path => hunks(base, head, path),
  config = defaultRules,
) {
  if (
    files.length === 0 ||
    deps.invalid.length > 0 ||
    files.some(
      f =>
        matches(f.path, config.paths.excluded) ||
        (f.binary &&
          (!testArea(f.path, config) ||
            matches(f.path, config.paths.sourceFiles))) ||
        [base, head].some(t => {
          const entry = t.paths.get(f.path);
          return (
            entry !== undefined &&
            entry.mode !== '100644' &&
            entry.mode !== '100755'
          );
        }),
    )
  )
    return;
  for (const spec of config.rules) {
    if (spec.type !== 'builtin' || !spec.enabled) continue;
    const hit = evaluate(spec);
    // A published workspace inside a test area can contain production code.
    if (hit === false) return;
    if (hit !== undefined) {
      const id = hit.id ?? spec.id;
      return { ...hit, id, title: definition(config, id).title };
    }
  }
  return undefined;
  /** @param {import('./rules.mjs').BuiltinRule} spec @returns {(Evidence & {id?:string}) | false | undefined} */
  function evaluate(spec) {
    switch (spec.builtin) {
      case 'lock-dedupe':
        if (files.length === 1 && dedupe.length > 0) return { blocks: dedupe };
        return;
      case 'test-area':
        if (
          files.every(
            f =>
              testArea(f.path, config) ||
              (only && matches(f.path, config.paths.integrationAllowlist)) ||
              (cleanLock === true && matches(f.path, config.paths.lockfile)),
          )
        ) {
          // Even a workspace nested under a test directory can ship production code.
          for (const f of files.filter(x => testArea(x.path, config))) {
            let d = posix.dirname(f.path);
            while (d !== '.') {
              if (base.published(d) || head.published(d)) {
                if (
                  !matches(f.path, config.paths.testFiles) &&
                  !matches(
                    f.path.slice(d.length + 1),
                    config.paths.packageTestDirs,
                  )
                )
                  return false;
                break;
              }
              d = posix.dirname(d);
            }
          }
          const budget = testBudget(base, head, files, rangesFor, config);
          if (
            budget.deleted > 0 ||
            budget.removed > 0 ||
            budget.skips.length > 0
          )
            return {
              standard: true,
              id:
                budget.skips.length > 0
                  ? 'test-skip-added'
                  : 'test-deleted-or-weakened',
              budget,
            };
          return {
            id:
              only || cleanLock === true
                ? 'clean-retirement'
                : 'test-or-example',
            budget,
            retired,
          };
        }
        return;
      case 'mdx-prose-only':
        if (files.every(f => matches(f.path, config.paths.docsRoot))) {
          for (const f of files)
            if (
              !proseOnly(
                base.read(f.path),
                head.read(f.path),
                rangesFor(f.path),
                config,
              )
            )
              return { standard: true, id: 'docs-executable', path: f.path };
          return {};
        }
        return;
      case 'non-exec-markdown':
        if (
          files.every(
            f =>
              matches(f.path, config.paths.nonDocMarkdown) &&
              !matches(f.path, config.paths.docsRoot) &&
              (!matches(f.path, config.paths.changesets) ||
                (base.read(f.path).match(/^---\r?\n[\s\S]*?^---$/m)?.[0] ??
                  '') ===
                  (head.read(f.path).match(/^---\r?\n[\s\S]*?^---$/m)?.[0] ??
                    '')),
          )
        )
          return {};
        return;
      case 'leaf-package':
        return leafPackage(
          base,
          head,
          files,
          impact,
          rangesFor,
          config,
          spec.params,
        );
    }
  }
}

/**
 * @param {Tier} tier
 * @param {number} count
 * @param {number} lines
 * @param {{code:string}[]} alerts
 * @param {Rules} config
 */
export function scoreFor(tier, count, lines, alerts, config = defaultRules) {
  const { base, cap } = config.tiers[tier],
    s = config.scoring;
  const files = Math.min(s.fileCap, count * s.fileWeight, cap - base);
  const linePoints = Math.min(
    s.linesCap,
    Math.ceil(lines / s.linesPerPoint),
    cap - base - files,
  );
  const alertPoints = Math.min(
    new Set(alerts.map(a => a.code)).size * s.alertWeight,
    cap - base - files - linePoints,
  );
  const scoreBreakdown = {
    [s.labels.base]: base,
    [s.labels.files]: files,
    [s.labels.lines]: linePoints,
    [s.labels.alerts]: alertPoints,
  };
  return { score: base + files + linePoints + alertPoints, scoreBreakdown };
}

/** @param {unknown} error */
function isParseError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'BABEL_PARSE_ERROR'
  );
}

/** @param {{commit?:string|undefined,base?:string|undefined,head?:string|undefined,author?:string|undefined,rules?:unknown,rulesPath?:string|undefined}} options */
export function analyze({
  commit,
  base: from,
  head: to = 'HEAD',
  author,
  rules,
  rulesPath,
}) {
  const config = loadRules(rules ?? rulesPath),
    { lockfile: lock, integrationAllowlist: allowlist } = config.paths;
  const head = tree(resolve(commit ?? to)),
    base = tree(
      resolve(
        commit !== undefined && commit !== '' ? `${head.rev}^1` : String(from),
      ),
    );
  const authorSource = author === undefined ? 'commit' : 'override';
  const renovate =
    author === undefined
      ? new RegExp(config.packages.renovate.commit, 'i').test(
          git('show', '-s', '--format=%an <%ae>', head.rev),
        )
      : new RegExp(config.packages.renovate.author, 'i').test(author);
  const files = changes(base, head),
    paths = new Set(files.map(f => f.path));
  const delta = paths.has(allowlist)
    ? allowlistDelta(base.read(allowlist), head.read(allowlist))
    : { removed: [], only: false };
  const dirs = retirements(head, files, delta.removed, config);
  const deps = manifestDelta(base, head, files, config);
  const impact = packageImpact(
    base,
    head,
    files.filter(
      f =>
        !testArea(f.path, config) &&
        !matches(f.path, config.paths.markdownFiles),
    ),
    config,
  );
  const controls = files
    .filter(f => controlPath(f.path, delta.only, config))
    .map(f => f.path);
  if (deps.invalid.includes(config.paths.rootManifest))
    controls.push(config.paths.rootManifest);
  /** @type {Detection[]} */
  const detected = brokenScripts(head, deps.missing, config);
  /** @type {Dedupe} */
  let dedupe = [];
  let cleanLock = false;
  if (dirs.size > 0 || paths.has(lock)) {
    const after = lockIndex(head.read(lock));
    for (const [dir, b] of after.importers)
      if (retiredKey(dir, dirs))
        detected.push({ code: 'retired-importer', dir, line: b.line });
    if (paths.has(lock)) {
      const before = lockIndex(base.read(lock));
      detected.push(...lockAlerts(before, after, deps));
      cleanLock = retirementOnly(before, after.text, dirs);
      if (files.length === 1) dedupe = deduplicated(before, after);
    }
  }
  /** @type {Alert[]} */
  const alerts = detected
    .filter(a => config.alerts[a.code].enabled)
    .map(a => ({ ...a, severity: config.alerts[a.code].severity }));
  const added = files.reduce((n, f) => n + f.added, 0),
    removed = files.reduce((n, f) => n + f.removed, 0);
  const metrics = {
    added,
    removed,
    totalLines: added + removed,
    fileCount: files.length,
    firstFile: files[0]?.path,
    reachablePackages: impact.reachablePackages.length,
  };
  /** @type {Map<string, import('./git.mjs').HunkRanges>} */
  const cache = new Map();
  /** @type {RangesFor} */
  const rangesFor = p => {
    const cached = cache.get(p);
    if (cached !== undefined) return cached;
    const ranges = hunks(base, head, p);
    cache.set(p, ranges);
    return ranges;
  };
  /** @type {{tier:Tier,rule:Decision}[]} */
  const candidates = [];
  /** @param {import('./rules.mjs').StatusRule['id']} id @param {Tier} tier */
  const status = (id, tier) =>
    candidates.push({
      tier,
      rule: { id, title: definition(config, id).title },
    });
  if (alerts.length > 0)
    status(
      'static-alert',
      alerts.some(a => a.severity === 'hard') ? 'deep' : 'standard',
    );
  let primitiveParseError = false;
  for (const spec of config.rules) {
    if (spec.type === 'status' || spec.type === 'builtin' || !spec.enabled)
      continue;
    let vars;
    try {
      vars = matchPrimitive(spec, {
        base,
        head,
        files,
        rangesFor,
        metrics,
        config,
      });
    } catch (error) {
      if (!isParseError(error)) throw error;
      primitiveParseError = true;
      continue;
    }
    if (vars == null) continue;
    if (spec.alert !== undefined)
      alerts.push({ ...spec.alert, ruleId: spec.id, vars });
    const tier =
      spec.alert?.severity === 'hard'
        ? 'deep'
        : spec.alert !== undefined && spec.tier === 'low-effort'
          ? 'standard'
          : spec.tier;
    candidates.push({ tier, rule: { id: spec.id, title: spec.title, vars } });
  }
  if (primitiveParseError) status('parse-error', 'standard');
  if (renovate) status('renovate', 'deep');
  if (controls.length > 0) status('control-file', 'deep');
  if (deps.contracts.length > 0) status('manifest-contract', 'deep');
  if (!candidates.some(c => c.tier !== 'low-effort')) {
    try {
      const rule = lowRule(
        base,
        head,
        files,
        {
          only: delta.only,
          retired: delta.removed,
          dedupe,
          cleanLock,
          deps,
          impact,
        },
        rangesFor,
        config,
      );
      if (rule !== undefined)
        candidates.push({
          tier: rule.standard === true ? 'standard' : 'low-effort',
          rule,
        });
    } catch (error) {
      if (!isParseError(error)) throw error;
      status('parse-error', 'standard');
    }
  }
  if (candidates.length === 0)
    status(
      deps.targets.size > 0 ? 'dependency-change' : 'general-change',
      'standard',
    );
  const winner = ['deep', 'standard', 'low-effort']
    .map(t => candidates.find(c => c.tier === t))
    .find(c => c !== undefined);
  if (winner === undefined) throw new Error('No triage decision');
  const { tier, rule } = winner;
  const policy = config.tiers[tier].comment;
  const overrides = alerts
    .map(a =>
      a.ruleId !== undefined
        ? definition(config, a.ruleId).comment
        : config.alerts[a.code].comment,
    )
    .concat(
      candidates
        .filter(c => c.tier === tier)
        .map(c => definition(config, c.rule.id).comment),
    )
    .filter(v => typeof v === 'boolean');
  return {
    base: base.rev,
    head: head.rev,
    authorSource,
    renovate,
    tier,
    label: config.tiers[tier].label,
    ...scoreFor(tier, files.length, added + removed, alerts, config),
    shouldComment:
      overrides.length > 0
        ? overrides.includes(true)
        : policy === 'always' || (policy === 'on-alert' && alerts.length > 0),
    rule,
    alerts,
    controls,
    contracts: deps.contracts,
    reachablePackages: impact.reachablePackages,
    added,
    removed,
    files,
  };
}
