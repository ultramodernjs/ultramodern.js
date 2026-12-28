import { definition, loadRules } from './rules.mjs';

/**
 * @import {Rules, Presentation, Fragment, Fields} from './rules.mjs'
 * @typedef {ReturnType<typeof import('./analyze.mjs').analyze>} Result
 * @typedef {Pick<Result,'rule'|'alerts'|'tier'|'label'|'score'> & Partial<Pick<Result,'files'|'added'|'removed'|'reachablePackages'>>} CardResult
 */

// Fence repository-controlled values individually (paths can contain Markdown).
/** @param {unknown} value */
const code = value => {
  const text = String(value).replace(/[\r\n\t]/g, ' '),
    ticks = '`'.repeat(
      1 + Math.max(0, ...Array.from(text.matchAll(/`+/g), m => m[0].length)),
    );
  return text.includes('`')
    ? `${ticks} ${text} ${ticks}`
    : `${ticks}${text}${ticks}`;
};

/** @param {string} template @param {Fields} vars @param {Rules['card']} card */
function interpolate(template, vars, card) {
  return template.replace(/\{(?:(code|few):)?(\w+)\}/g, (_, mode, key) => {
    const value = vars[key] ?? '';
    if (mode === 'few') {
      const items = Array.isArray(value) ? value : [value];
      return (
        items.slice(0, card.listLimit).map(code).join(card.listSeparator) +
        (items.length > card.listLimit
          ? card.listOverflow.replaceAll('{count}', String(items.length))
          : '')
      );
    }
    return mode === 'code' || typeof value === 'string' || Array.isArray(value)
      ? code(value)
      : String(value);
  });
}
/** @param {Result['rule']} rule */
function ruleVars(rule) {
  /** @type {Fields} */
  const vars = { ...rule, ...rule.vars };
  if (rule.budget !== undefined)
    Object.assign(vars, {
      deleted: rule.budget.deleted,
      assertionsAdded: rule.budget.added,
      assertionsRemoved: rule.budget.removed,
    });
  if (rule.source !== undefined) {
    const { path, before, after, entries } = rule.source;
    const symbols = [...after, ...before],
      symbol =
        symbols.find(s => !('typeOnly' in s) || s.typeOnly !== true) ??
        symbols[0];
    Object.assign(vars, {
      path,
      location: symbol !== undefined ? path + ':' + symbol.line : path,
      symbol: symbol?.name,
      entries,
      noEntries: entries.length === 0,
    });
  }
  return vars;
}
/** @param {CardResult} result @param {{rules?: Rules, rulesPath?: string | undefined}} [options] */
export function render(result, { rules, rulesPath } = {}) {
  const config = loadRules(rules ?? rulesPath),
    {
      card,
      paths: { lockfile },
    } = config;
  const { rule, alerts } = result;
  const metrics = {
    fileCount: result.files?.length ?? 0,
    firstFile: result.files?.[0]?.path,
    added: result.added ?? 0,
    removed: result.removed ?? 0,
    totalLines: (result.added ?? 0) + (result.removed ?? 0),
    reachablePackages: result.reachablePackages?.length ?? 0,
  };
  const rankedAlerts = alerts
    .filter(a => a.ruleId !== rule.id)
    .sort(
      (a, b) => Number(b.severity === 'hard') - Number(a.severity === 'hard'),
    );
  /** @param {Result['alerts'][number]} a @returns {Presentation} */
  const alertSpec = a =>
    a.ruleId !== undefined
      ? definition(config, a.ruleId)
      : config.alerts[a.code];
  /** @type {{spec: Presentation, vars: Fields}[]} */
  const records = rankedAlerts.map(a => {
    /** @type {Fields} */
    const { file, line, pkg, dir, from, to } = a;
    return {
      spec: alertSpec(a),
      vars: {
        ...metrics,
        ...a,
        location: (file ?? lockfile) + ':' + line,
        pkg: pkg ?? dir,
        from: from ?? card.absent,
        to: to ?? card.absent,
        ...a.vars,
      },
    };
  });
  const winner = definition(config, rule.id);
  if (rule.id !== 'static-alert')
    records.unshift({ spec: winner, vars: { ...metrics, ...ruleVars(rule) } });
  let title = winner.title;
  if (rule.id === 'static-alert') {
    const first = alerts[0];
    if (first === undefined) throw new TypeError('Missing static alert');
    title = alertSpec(first).title;
  }
  const facts = records.flatMap(({ spec, vars }) => {
    /** @param {Fragment} fragment */
    const part = fragment => {
      if (typeof fragment === 'string')
        return interpolate(fragment, vars, card);
      const v = vars[fragment.when];
      return (Array.isArray(v) ? v.length > 0 : Boolean(v))
        ? interpolate(fragment.text, vars, card)
        : '';
    };
    return (spec.facts.length > 0 ? spec.facts : card.facts)
      .map(f => (Array.isArray(f) ? f.map(part).join('') : part(f)))
      .filter(Boolean);
  });
  return [
    card.marker,
    `**${config.tiers[result.tier].icon} ${result.label} · ${result.score}/100｜${title}**`,
    ...facts.slice(0, card.maxFacts).map(f => '- ' + f),
  ].join('\n');
}
