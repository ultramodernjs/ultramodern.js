import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

/**
 * @typedef {Record<string, unknown>} Fields
 * @typedef {typeof tiers[number]} Tier
 * @typedef {'hard' | 'soft'} Severity
 * @typedef {string | {when:string, text:string}} Fragment
 * @typedef {Fragment | Fragment[]} Fact
 * @typedef {{title:string, facts:Fact[], comment?:boolean|undefined}} Presentation
 * @typedef {{maxSrcFiles:number,maxChangedLines:number,maxTestFiles:number,maxChangesets:number,allowedBump:'patch'|'minor'|'major'}} LeafParams
 * @typedef {Presentation & {id:string,type:'builtin',enabled:boolean,alert?:never,outcomes?:Record<string,{title:string,comment?:boolean,facts?:Fact[]}>} & ({builtin:'leaf-package',params:LeafParams}|{builtin:Exclude<keyof typeof builtinVars,'leaf-package'>,params:Record<string,never>})} BuiltinRule
 * @typedef {Presentation & {type:'status',id:typeof statuses[number],enabled?:never,alert?:never,outcomes?:never}} StatusRule
 * @typedef {Presentation & {id:string,type:keyof typeof primitiveKeys,enabled:boolean,tier:Tier,alert?:{code:string,severity:Severity},outcomes?:never,files?:string[],exclude?:string[],statuses?:('A'|'M'|'D')[],match?:'any'|'all',addedRegex?:string,removedRegex?:string,publishedOnly?:boolean,fields?:string[],dependencies?:string[],direction?:'added'|'removed'|'both',calls?:string[],imports?:string[],commentsRegex?:string,nodeTypes?:string[]} & Partial<Record<typeof metricKeys[number],number>>} PrimitiveRule
 * @typedef {StatusRule | BuiltinRule | PrimitiveRule} Rule
 * @typedef {{
 * tiers:Record<Tier,{label:string,color:string,description:string,icon:string,base:number,cap:number,comment:'always'|'on-alert'|'never'}>,
 * scoring:Record<typeof weights[number],number> & {labels:Record<'base'|'files'|'lines'|'alerts',string>},
 * paths:Record<typeof literals[number],string> & Record<typeof patterns[number]|'commandRoots',string[]>,
 * packages:{coreEntries:string[],coreDependencies:string[],contractFields:string[],depGroups:string[],runtimeDepGroups:string[],rootVersionGroup:string,implicitGroup:string,renovate:{author:string,commit:string}},
 * detectors:Record<typeof tokens[number],string[]> & {assertionCall:string,dangerCommentsRegex:string,rootVersionRegex:string,packageCommands:Record<string,{package:string[],directory:string[]}>},
 * alerts:Record<keyof typeof alertVars,Presentation & {enabled:boolean,severity:Severity}>,
 * rules:Rule[],
 * card:{marker:string,maxFacts:number,listLimit:number,listOverflow:string,listSeparator:string,absent:string,facts:Fact[]}
 * }} Rules
 */
/** @param {string} where @param {string} message @returns {never} */
function fail(where, message) {
  throw new TypeError(`Invalid triage rules at ${where}: ${message}`);
}
/** @template {string} K
 * @param {unknown} value @param {string} where @param {readonly K[]} required @param {readonly string[]} optional @returns {asserts value is Fields & Record<K,unknown>} */
function object(value, where, required, optional = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail(where, 'expected an object');
  for (const key of Object.keys(value))
    if (![...required, ...optional].includes(key))
      fail(where, `unknown key ${key}`);
  for (const key of required)
    if (!Object.hasOwn(value, key)) fail(where, `missing key ${key}`);
}
/** @param {unknown} value @param {string} where @returns {asserts value is string} */
function string(value, where) {
  if (typeof value !== 'string' || value.trim() === '')
    fail(where, 'expected a nonempty string');
}
/** @param {unknown} value @param {string} where */
function bool(value, where) {
  if (typeof value !== 'boolean') fail(where, 'expected a boolean');
}
/** @param {unknown} value @param {string} where @param {number} min @returns {asserts value is number} */
function integer(value, where, min = 0) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min)
    fail(where, `expected integer >= ${min}`);
}
/** @template {string} T
 * @param {unknown} value @param {string} where @param {readonly T[]} options @returns {asserts value is T} */
function choice(value, where, options) {
  if (!options.some(option => option === value))
    fail(where, `expected one of ${options.join(', ')}`);
}
/** @param {unknown} value @param {string} where @param {(value:unknown,where:string)=>void} validate */
function list(value, where, validate = string) {
  if (!Array.isArray(value)) fail(where, 'expected an array');
  value.forEach((v, i) => validate(v, `${where}[${i}]`));
}
/** @param {unknown} value @param {string} where */
function regex(value, where) {
  string(value, where);
  try {
    new RegExp(value);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    fail(where, error.message);
  }
}
/** @param {unknown} value @param {string} where @returns {asserts value is string} */
function glob(value, where) {
  checkGlob(value, where, true);
}
/** @param {unknown} value @param {string} where @param {boolean} repositoryPath */
function checkGlob(value, where, repositoryPath) {
  string(value, where);
  if (
    value.includes('\0') ||
    (repositoryPath &&
      (posix.isAbsolute(value) || value.split('/').includes('..')))
  )
    fail(where, 'expected a relative POSIX glob');
  // matchesGlob treats unclosed groups as literals. Reject those common typos
  // in configuration while allowing escaped literal brackets.
  /** @type {string[]} */
  const stack = [];
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (escaped) escaped = false;
    else if (c === '\\') escaped = true;
    else if (stack.at(-1) === ']') {
      if (c === ']') stack.pop();
    } else if (c === '*' && value[i + 1] === '*' && stack.includes('}')) {
      fail(where, 'globstar inside brace alternatives');
    } else if (c === '[') stack.push(']');
    else if (c === '{') stack.push('}');
    else if (c === '}' && stack.pop() !== '}')
      fail(where, 'unbalanced glob braces');
  }
  if (escaped || stack.length > 0) fail(where, 'incomplete glob');
  posix.matchesGlob('path', value);
}
// Native globstars skip hidden directories. Prefix each segment on both sides
// when a path contains dotfiles, so wildcards also cover tracked hidden files.
// Keep ** as a whole segment so it retains its native recursive semantics.
/** @param {string} file @param {string|string[]} patterns */
export function matches(file, patterns) {
  const hidden = /(?:^|\/)\.[^/]/.test(file);
  return (Array.isArray(patterns) ? patterns : [patterns]).some(pattern => {
    if (posix.matchesGlob(file, pattern)) return true;
    if (!hidden) return false;
    /** @param {string} part */
    const prefix = part => (part !== '' ? '_' + part : '');
    return posix.matchesGlob(
      file.split('/').map(prefix).join('/'),
      pattern
        .split('/')
        .map(part => (part === '**' ? part : prefix(part)))
        .join('/'),
    );
  });
}

const weights = Object.freeze(
  /** @type {const} */ ([
    'fileWeight',
    'fileCap',
    'linesPerPoint',
    'linesCap',
    'alertWeight',
  ]),
);
const literals = Object.freeze(
  /** @type {const} */ ([
    'lockfile',
    'integrationAllowlist',
    'prebundleConstant',
    'integrationRoot',
    'rootManifest',
  ]),
);
const patterns = Object.freeze(
  /** @type {const} */ ([
    'controls',
    'controlExcludes',
    'excluded',
    'testRoots',
    'testFiles',
    'packageTestDirs',
    'docsRoot',
    'nonDocMarkdown',
    'changesetFiles',
    'sourceFiles',
    'packageFiles',
    'markdownFiles',
    'packages',
    'changesets',
    'packageSources',
    'publishedDirs',
    'workflows',
    'commandExcludes',
  ]),
);
const tokens = Object.freeze(
  /** @type {const} */ ([
    'skipMarkers',
    'dangerCalls',
    'dangerNodeTypes',
    'fsWritePrefixes',
    'fsModules',
    'childModules',
    'commandRunners',
    'mdxFenceKeywords',
    'commandTags',
  ]),
);
const context = [
  'fileCount',
  'added',
  'removed',
  'totalLines',
  'firstFile',
  'reachablePackages',
];
const tiers = Object.freeze(
  /** @type {const} */ (['low-effort', 'standard', 'deep']),
);
const severities = ['hard', 'soft'];
const budget = ['retired', 'deleted', 'assertionsAdded', 'assertionsRemoved'];
const leaf = [
  'path',
  'symbol',
  'entries',
  'testAssertions',
  'location',
  'noEntries',
];
const builtinVars = {
  'lock-dedupe': ['blocks'],
  'test-area': budget,
  'mdx-prose-only': ['path'],
  'non-exec-markdown': [],
  'leaf-package': leaf,
};
const outcomes = {
  'lock-dedupe': [],
  'non-exec-markdown': [],
  'test-area': [
    'clean-retirement',
    'test-or-example',
    'test-skip-added',
    'test-deleted-or-weakened',
  ],
  'mdx-prose-only': ['docs-executable'],
  'leaf-package': ['leaf-has-dependents'],
};
const statuses = Object.freeze(
  /** @type {const} */ ([
    'static-alert',
    'renovate',
    'control-file',
    'manifest-contract',
    'dependency-change',
    'general-change',
    'parse-error',
  ]),
);
const alertVars = {
  'broken-script': ['location', 'file', 'line', 'pkg', 'dir', 'key'],
  'retired-importer': ['location', 'line', 'dir'],
  'implicit-dependency': ['location', 'line', 'dir', 'name', 'from', 'to'],
  'lock-drift': ['packages', 'importers'],
};
const metricKeys = Object.freeze(
  /** @type {const} */ ([
    'minFiles',
    'maxFiles',
    'minLines',
    'maxLines',
    'minAdded',
    'minRemoved',
    'minReachablePackages',
  ]),
);
const primitiveKeys = {
  path: ['files', 'exclude', 'statuses', 'match'],
  diff: ['files', 'exclude', 'addedRegex', 'removedRegex'],
  manifest: ['files', 'exclude', 'publishedOnly', 'fields', 'dependencies'],
  ast: [
    'direction',
    'files',
    'exclude',
    'calls',
    'imports',
    'commentsRegex',
    'nodeTypes',
  ],
  stats: metricKeys,
};
const primitiveVars = {
  path: ['file', 'files', 'count'],
  diff: ['file', 'line', 'location', 'match', 'files', 'count'],
  manifest: ['file', 'files', 'fields', 'deps', 'count'],
  ast: ['side', 'file', 'line', 'location', 'symbol', 'files', 'count'],
  stats: [],
};
/** @param {unknown} value @param {string} where @param {readonly string[]} vars @returns {asserts value is string} */
function template(value, where, vars) {
  string(value, where);
  if (value.includes('`'))
    fail(where, 'use a typed placeholder instead of a raw backtick');
  if (value.includes('\\{')) fail(where, 'backslash before placeholder');
  if (value.includes('}{'))
    fail(where, 'adjacent placeholders require a separator');
  const rest = value.replace(
    /\{(?:(?:few|code):)?([A-Za-z]\w*)\}/g,
    (_, key) => {
      if (!vars.includes(key)) fail(where, `unknown placeholder {${key}}`);
      return '';
    },
  );
  if (/[{}]/.test(rest)) fail(where, 'invalid placeholder');
}
/** @param {{title?:unknown,facts?:unknown,comment?:unknown} & Fields} item @param {string} where @param {readonly string[]} vars */
function presentation(item, where, vars) {
  string(item.title, where + '.title');
  facts(item.facts, where + '.facts', [...context, ...vars]);
  if ('comment' in item) bool(item.comment, where + '.comment');
}
/** @param {unknown} value @param {string} where @param {readonly string[]} vars */
function facts(value, where, vars) {
  /** @param {unknown} fact @param {string} at */
  function part(fact, at) {
    if (typeof fact === 'string') {
      template(fact, at, vars);
      return fact;
    }
    object(fact, at, ['when', 'text']);
    choice(fact.when, at + '.when', vars);
    template(fact.text, at + '.text', vars);
    return fact.text;
  }
  list(value, where, (fact, at) => {
    if (!Array.isArray(fact)) {
      part(fact, at);
      return;
    }
    let needsSeparator = false;
    list(fact, at, (fragment, loc) => {
      if (
        typeof fragment === 'string' &&
        fragment.length > 0 &&
        fragment.trim() === ''
      ) {
        needsSeparator = false;
        return;
      }
      const text = part(fragment, loc);
      const conditional = typeof fragment !== 'string';

      if (needsSeparator && text.startsWith('{'))
        fail(
          loc,
          'placeholder needs a separator after a placeholder or backslash',
        );
      needsSeparator =
        text.endsWith('}') ||
        text.endsWith('\\') ||
        (conditional && needsSeparator);
    });
  });
}
/** @param {unknown} value @returns {value is Fields & {enabled?:unknown,builtin?:unknown,params?:unknown,outcomes?:unknown,facts?:unknown,tier?:unknown,alert?:unknown}} */
function isRuleObject(value) {
  return value !== null && typeof value === 'object';
}
/** @template {object} T
 * @param {unknown} value @param {string} where @param {T} table @returns {asserts value is keyof T & string} */
function tableKey(value, where, table) {
  choice(value, where, Object.keys(table));
}
const baseKeys = ['id', 'type', 'title', 'facts'];
/** @param {unknown} rule @param {string} at @param {(id:unknown,where:string)=>void} record @returns {asserts rule is Rule} */
function validateRule(rule, at, record) {
  if (!isRuleObject(rule)) fail(at, 'expected a rule object');
  const { type, id } = rule;
  record(id, at);
  if (type === 'status') {
    object(rule, at, baseKeys, ['comment']);
    choice(id, at, statuses);
    presentation(rule, at, []);
    return;
  }
  bool(rule.enabled, at + '.enabled');
  if (type === 'builtin') {
    const name = rule.builtin;
    tableKey(name, at + '.builtin', builtinVars);
    const children = outcomes[name];
    object(
      rule,
      at,
      [
        ...baseKeys,
        'enabled',
        'params',
        'builtin',
        ...(children.length > 0 ? ['outcomes'] : []),
      ],
      ['comment'],
    );
    const limits = [
      'maxSrcFiles',
      'maxChangedLines',
      'maxTestFiles',
      'maxChangesets',
    ];
    object(
      rule.params,
      at + '.params',
      name === 'leaf-package' ? [...limits, 'allowedBump'] : [],
    );
    if (name === 'leaf-package') {
      for (const k of limits) integer(rule.params[k], at + '.params.' + k);
      const { allowedBump } = rule.params;
      choice(allowedBump, at + '.params.allowedBump', [
        'patch',
        'minor',
        'major',
      ]);
    }
    if (children.length > 0) {
      const descriptions = rule.outcomes;
      object(descriptions, at + '.outcomes', children);
      for (const child of children) {
        record(child, at + '.outcomes');
        /** @type {unknown} */
        const desc = descriptions[child];
        object(
          desc,
          at + '.outcomes.' + child,
          ['title'],
          ['comment', 'facts'],
        );
        presentation(
          { facts: rule.facts, ...desc },
          at + '.outcomes.' + child,
          builtinVars[name],
        );
      }
    }
    presentation(rule, at, builtinVars[name]);
    return;
  }
  tableKey(type, at + '.type', primitiveKeys);
  object(
    rule,
    at,
    [...baseKeys, 'enabled', 'tier'],
    ['alert', 'comment', ...primitiveKeys[type]],
  );
  choice(rule.tier, at + '.tier', tiers);
  if ('alert' in rule) {
    object(rule.alert, at + '.alert', ['code', 'severity']);
    identifier(rule.alert.code, at + '.alert.code');
    choice(rule.alert.severity, at + '.alert.severity', severities);
  }
  for (const key of primitiveKeys[type]) {
    if (!(key in rule)) continue;
    /** @type {unknown} */
    const v = rule[key];
    const w = at + '.' + key;
    if (Array.isArray(v) && v.length === 0 && key !== 'exclude')
      fail(w, 'expected a nonempty selector');
    if (key === 'direction') choice(v, w, ['added', 'removed', 'both']);
    else if (metricKeys.some(metric => metric === key)) integer(v, w);
    else if (key.endsWith('Regex')) regex(v, w);
    else if (key === 'match') choice(v, w, ['any', 'all']);
    else if (key === 'statuses')
      list(v, w, (s, p) => choice(s, p, ['A', 'M', 'D']));
    else if (key === 'publishedOnly') bool(v, w);
    else if (key === 'imports')
      list(v, w, (pattern, at) => checkGlob(pattern, at, false));
    else if (['files', 'exclude', 'dependencies'].includes(key))
      list(v, w, glob);
    else list(v, w);
  }
  const requiredSelectors = {
    manifest: ['fields', 'dependencies'],
    path: ['files'],
    diff: ['addedRegex', 'removedRegex'],
    ast: ['calls', 'imports', 'commentsRegex', 'nodeTypes'],
    stats: metricKeys,
  };
  if (!requiredSelectors[type].some(k => k in rule))
    fail(at, 'missing selector');
  presentation(rule, at, primitiveVars[type]);
}
/** @param {unknown} value @param {string} where @returns {asserts value is string} */
function identifier(value, where) {
  string(value, where);
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value))
    fail(where, 'expected a kebab-case identifier');
}
/** @param {unknown} rules @returns {asserts rules is Rule[]} */
function validateRuleList(rules) {
  /** @type {Set<string>} */
  const ids = new Set();
  list(rules, 'rules', (r, at) => {
    validateRule(r, at, (id, w) => {
      identifier(id, w + '.id');
      if (ids.has(id)) fail(w, `duplicate rule ID ${id}`);
      ids.add(id);
    });
  });
}
/** @param {unknown} config @returns {Rules} */
export function validateRules(config) {
  checkRules(config);
  return config;
}
/** @param {unknown} config @returns {asserts config is Rules} */
function checkRules(config) {
  object(config, 'config', [
    'tiers',
    'scoring',
    'paths',
    'packages',
    'detectors',
    'alerts',
    'rules',
    'card',
  ]);
  object(config.tiers, 'tiers', tiers);
  for (const [id, t] of Object.entries(config.tiers)) {
    const at = 'tiers.' + id;
    object(t, at, [
      'label',
      'color',
      'description',
      'icon',
      'base',
      'cap',
      'comment',
    ]);
    for (const k of ['label', 'color', 'description', 'icon'])
      string(t[k], at + '.' + k);
    if (typeof t.color !== 'string' || !/^[\da-f]{6}$/i.test(t.color))
      fail(at + '.color', 'expected six hex digits');
    integer(t.base, at + '.base');
    integer(t.cap, at + '.cap', t.base);
    choice(t.comment, at + '.comment', ['always', 'on-alert', 'never']);
  }
  const score = config.scoring;

  object(score, 'scoring', [...weights, 'labels']);
  for (const k of weights)
    integer(score[k], 'scoring.' + k, k === 'linesPerPoint' ? 1 : 0);
  const { labels } = score;
  object(labels, 'scoring.labels', ['base', 'files', 'lines', 'alerts']);
  for (const v of Object.values(labels)) string(v, 'scoring.labels');
  if (new Set(Object.values(labels)).size !== 4)
    fail('scoring.labels', 'expected distinct labels');

  object(config.paths, 'paths', [...literals, ...patterns, 'commandRoots']);
  /** @param {unknown} value @param {string} where */
  function literalPath(value, where) {
    glob(value, where);
    if (/[*?{}[\]\\]|[@+!]\(/.test(value))
      fail(where, 'expected a literal path');
  }
  for (const k of literals) literalPath(config.paths[k], 'paths.' + k);
  const { commandRoots } = config.paths;
  list(commandRoots, 'paths.commandRoots', literalPath);
  for (const k of patterns) list(config.paths[k], 'paths.' + k, glob);
  const p = config.packages;
  object(p, 'packages', [
    'coreEntries',
    'coreDependencies',
    'contractFields',
    'depGroups',
    'runtimeDepGroups',
    'rootVersionGroup',
    'implicitGroup',
    'renovate',
  ]);
  for (const k of ['coreEntries', 'coreDependencies'])
    list(p[k], 'packages.' + k, glob);
  for (const k of ['contractFields', 'depGroups', 'runtimeDepGroups'])
    list(p[k], 'packages.' + k);
  for (const k of ['rootVersionGroup', 'implicitGroup'])
    string(p[k], 'packages.' + k);
  object(p.renovate, 'packages.renovate', ['author', 'commit']);
  for (const k of ['author', 'commit'])
    regex(p.renovate[k], 'packages.renovate.' + k);
  const d = config.detectors;

  object(d, 'detectors', [
    'assertionCall',
    'dangerCommentsRegex',
    'rootVersionRegex',
    'packageCommands',
    ...tokens,
  ]);
  for (const k of tokens) list(d[k], 'detectors.' + k);
  const {
    assertionCall,
    rootVersionRegex,
    packageCommands,
    dangerCommentsRegex,
  } = d;
  string(assertionCall, 'detectors.assertionCall');
  regex(rootVersionRegex, 'detectors.rootVersionRegex');
  if (
    packageCommands === null ||
    typeof packageCommands !== 'object' ||
    Array.isArray(packageCommands)
  )
    fail('detectors.packageCommands', 'expected an object');
  for (const [cmd, modes] of Object.entries(packageCommands)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(cmd))
      fail('detectors.packageCommands', 'invalid command name');
    const at = 'detectors.packageCommands.' + cmd;
    object(modes, at, ['package', 'directory']);
    list(modes.package, at + '.package');
    list(modes.directory, at + '.directory');
  }
  regex(dangerCommentsRegex, 'detectors.dangerCommentsRegex');
  object(config.alerts, 'alerts', Object.keys(alertVars));
  for (const [id, a] of Object.entries(config.alerts)) {
    tableKey(id, 'alerts', alertVars);
    const at = 'alerts.' + id;
    object(a, at, ['enabled', 'severity', 'title', 'facts'], ['comment']);
    bool(a.enabled, at + '.enabled');
    choice(a.severity, at + '.severity', severities);
    presentation(a, at, alertVars[id]);
  }
  const rules = config.rules;
  validateRuleList(rules);
  const codes = new Set(Object.keys(config.alerts));
  for (const rule of rules) {
    if (rule.alert === undefined) continue;
    if (codes.has(rule.alert.code))
      fail(rule.id + '.alert.code', 'reserved or duplicate alert code');
    codes.add(rule.alert.code);
  }
  for (const id of statuses)
    if (!rules.some(r => r.type === 'status' && r.id === id))
      fail('rules', 'missing status ' + id);
  const c = config.card;
  object(c, 'card', [
    'marker',
    'maxFacts',
    'listLimit',
    'listOverflow',
    'listSeparator',
    'absent',
    'facts',
  ]);
  for (const k of ['marker', 'listSeparator', 'absent'])
    string(c[k], 'card.' + k);
  if (
    typeof c.listSeparator !== 'string' ||
    c.listSeparator.includes('`') ||
    c.listSeparator.endsWith('\\')
  )
    fail('card.listSeparator', 'separator must preserve Markdown code spans');
  for (const k of ['maxFacts', 'listLimit']) integer(c[k], 'card.' + k, 1);
  template(c.listOverflow, 'card.listOverflow', ['count']);
  if (c.listOverflow.includes(':count}'))
    fail('card.listOverflow', 'expected {count}');
  facts(c.facts, 'card.facts', context);
}

/** @param {Rules} config @param {string} id @returns {Presentation} */
export function definition(config, id) {
  for (const rule of config.rules) {
    if (rule.id === id) return rule;
    if (rule.outcomes !== undefined && Object.hasOwn(rule.outcomes, id)) {
      const outcome = rule.outcomes[id];
      if (outcome !== undefined)
        return { facts: rule.facts, comment: rule.comment, ...outcome };
    }
  }
  throw new Error(`Unknown triage rule: ${id}`);
}

/** @param {string|URL} path */
function readRules(path) {
  return validateRules(JSON.parse(readFileSync(path, 'utf8')));
}
export const defaultRules = readRules(new URL('./rules.json', import.meta.url));
/** @param {unknown} source */
export function loadRules(source) {
  if (source === undefined) return defaultRules;
  if (typeof source === 'string' || source instanceof URL)
    return readRules(source);
  return validateRules(source);
}
