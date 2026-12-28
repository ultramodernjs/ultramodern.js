/**
 * @typedef {string | number | boolean} Literal
 * @typedef {'local' | 'workspace' | 'external'} Origin
 * @typedef {{ optional?: boolean, readonly?: boolean, kind?: 'method' | 'property', literals?: Literal[] | undefined }} Member
 * @typedef {Record<string, Member>} Members
 * @typedef {object} SymbolInfo
 * @property {'value' | 'type' | 'both'} kind
 * @property {Origin} origin
 * @property {false} [unknown]
 * @property {Literal[] | undefined} [literals]
 * @property {Members} [properties]
 * @property {Members} [instance]
 * @property {Members} [static]
 * @property {boolean} [indexed]
 * @property {string[]} [members]
 * @property {boolean} [callable]
 * @property {number} [min]
 * @property {boolean[]} [optional]
 */
/**
 * @typedef {SymbolInfo | { unknown: true }} ExportedSymbol
 * @typedef {{ target: string, available: boolean, symbols?: Record<string, ExportedSymbol>, incomplete?: boolean }} Entry
 * @typedef {Record<string, Entry>} Variants
 * @typedef {Record<string, Variants>} Paths
 * @typedef {{ version: 1, mode: 'source' | 'dist', packages: Record<string, Paths> }} Snapshot
 * @typedef {'union-narrowed' | 'export-degraded-to-type' | 'required-params-increased' | 'property-removed' | 'member-removed' | 'property-became-required' | 'property-became-readonly' | 'subpath-removed' | 'types-entry-removed' | 'export-removed'} Rule
 * @typedef {{ condition?: string, symbol?: string, member?: string, origin?: Origin }} Location
 * @typedef {Location & { pkg: string, subpath: string, symbol: string, origin: Origin, rule: Rule, message: string, maybeDependencyInduced: boolean }} BreakingChange
 * @typedef {{ breaking: BreakingChange[] }} DiffResult
 * @typedef {(rule: Rule, message: string, member?: string) => void} Report
 */

/**
 * @param {Literal[] | undefined} before
 * @param {Literal[] | undefined} after
 * @param {Report} report
 * @param {string} [member]
 */
function compareLiterals(before, after, report, member) {
  if (before === undefined || after === undefined) return;
  const missing = before.filter(value => !after.includes(value));
  if (missing.length > 0) {
    report(
      'union-narrowed',
      '移除了可选字面量 ' + missing.map(v => JSON.stringify(v)).join('、'),
      member,
    );
  }
}

/**
 * @param {SymbolInfo} before
 * @param {SymbolInfo} after
 * @param {Report} report
 */
function compareSymbol(before, after, report) {
  if (before.kind !== 'type' && after.kind === 'type') {
    report('export-degraded-to-type', '运行时导出变为仅类型导出');
  }
  compareLiterals(before.literals, after.literals, report);
  if (
    before.callable === true &&
    after.callable === true &&
    ((before.min !== undefined &&
      after.min !== undefined &&
      before.min < after.min) ||
      before.optional?.some(
        (optional, i) => optional && after.optional?.[i] === false,
      ) === true)
  )
    report('required-params-increased', '调用时需要提供更多必填参数');

  /** @type {('properties' | 'instance' | 'static')[]} */
  const groups = ['properties', 'instance', 'static'];
  for (const group of groups) {
    const previous = before[group];
    const current = after[group];
    if (previous === undefined || current === undefined) continue;
    for (const [key, old] of Object.entries(previous)) {
      const member = group === 'static' ? 'static ' + key : key;
      const next = Object.hasOwn(current, key) ? current[key] : undefined;
      if (next === undefined) {
        if (after.indexed !== true)
          report(
            group === 'properties' ? 'property-removed' : 'member-removed',
            '移除了公开成员',
            member,
          );
        continue;
      }
      if (old.optional === true && next.optional !== true)
        report('property-became-required', '可选属性变为必填', member);
      if (old.readonly !== true && next.readonly === true)
        report('property-became-readonly', '可写属性变为只读', member);
      compareLiterals(old.literals, next.literals, report, member);
    }
  }
  if (after.members !== undefined) {
    for (const key of before.members ?? []) {
      if (!after.members.includes(key))
        report('member-removed', '移除了公开成员', key);
    }
  }
}

/**
 * @param {Snapshot} base
 * @param {Snapshot} head
 * @param {{ lockChanged?: boolean, packages?: string[] }} [options]
 * @returns {DiffResult}
 */
export function diff(base, head, { lockChanged = false, packages } = {}) {
  if (base.version !== 1 || head.version !== 1)
    throw new Error('Unsupported snapshot version');
  /** @type {BreakingChange[]} */
  const breaking = [];
  for (const [pkg, paths] of Object.entries(base.packages)) {
    if (packages !== undefined && !packages.includes(pkg)) continue;
    for (const [subpath, variants] of Object.entries(paths)) {
      /**
       * @param {Rule} rule
       * @param {string} message
       * @param {Location} [location]
       */
      function add(
        rule,
        message,
        { condition, symbol = '', member, origin = 'local' } = {},
      ) {
        breaking.push({
          pkg,
          subpath,
          symbol,
          ...(member === undefined ? {} : { member }),
          ...(condition !== undefined && condition !== '' ? { condition } : {}),
          rule,
          message,
          origin,
          maybeDependencyInduced: lockChanged && origin === 'external',
        });
      }
      const current = head.packages[pkg]?.[subpath];
      if (current === undefined) {
        add('subpath-removed', '移除了公开导出路径');
        continue;
      }
      // A new condition can override the previous default. A removed condition
      // can still be served by the new default.
      for (const condition of new Set([
        ...Object.keys(variants),
        ...Object.keys(current),
      ])) {
        const old = variants[condition] ?? variants[''];
        const next = current[condition] ?? current[''];
        if (old === undefined) continue;
        if (
          condition !== '' &&
          old.target === variants['']?.target &&
          next?.target === current['']?.target
        )
          continue;
        if (
          next === undefined ||
          (head.mode === 'dist' && old.available && !next.available)
        ) {
          add('types-entry-removed', '移除了类型声明入口', { condition });
          continue;
        }
        if (old.symbols === undefined || next.symbols === undefined) continue;
        for (const [symbol, before] of Object.entries(old.symbols)) {
          if (before.unknown === true) continue;
          /** @type {Report} */
          const report = (rule, message, member) =>
            add(rule, message, {
              symbol,
              condition,
              ...(member === undefined ? {} : { member }),
              origin: before.origin,
            });
          const after = Object.hasOwn(next.symbols, symbol)
            ? next.symbols[symbol]
            : undefined;
          if (after === undefined) {
            if (next.incomplete !== true)
              report('export-removed', '移除了公开导出');
            continue;
          }
          if (after.unknown !== true) compareSymbol(before, after, report);
        }
      }
    }
  }
  return { breaking };
}
