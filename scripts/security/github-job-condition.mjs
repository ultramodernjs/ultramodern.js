/**
 * @typedef {'&&' | '||' | '=='} Operator
 * @typedef {{ type: 'literal', value: string | boolean }} Literal
 * @typedef {{ offset: number } & (Literal | { type: 'identifier', value: string } | { type: Operator | '(' | ')' | ',' | 'eof' })} Token
 * @typedef {Literal | { type: 'reference', path: string[] } |
 *   { type: 'call', name: 'always' | 'cancelled' | 'format', args: Expression[] } |
 *   { type: 'binary', operator: Operator, left: Expression, right: Expression }} Expression
 * @typedef {Record<string, unknown>} Fields
 * @typedef {Map<string, unknown> | Fields} Results
 * @typedef {{ results: Results, context: Fields, directNeeds: Set<string>, cancelled: boolean }} Environment
 */

const STATUS_FUNCTIONS = new Set(['always', 'cancelled', 'failure', 'success']);

const MISSING = Symbol('missing GitHub expression value');

/**
 * @param {string} source
 * @param {number} offset
 * @param {string} message
 */
function syntaxError(source, offset, message) {
  return new SyntaxError(
    `${message} at offset ${offset} in ${JSON.stringify(source)}`,
  );
}

/** @param {string} condition */
function unwrapExpression(condition) {
  const source = condition.trim();
  if (!source.startsWith('${{')) {
    return source;
  }
  if (!source.endsWith('}}')) {
    throw syntaxError(source, source.length, 'Unterminated expression wrapper');
  }
  return source.slice(3, -2).trim();
}

/** @param {string} condition */
function tokenize(condition) {
  const source = unwrapExpression(condition);
  /** @type {Token[]} */
  const tokens = [];
  let offset = 0;

  while (offset < source.length) {
    const character = source.charAt(offset);
    if (/\s/u.test(character)) {
      offset += 1;
      continue;
    }

    const operator = source.slice(offset, offset + 2);
    if (operator === '&&' || operator === '||' || operator === '==') {
      tokens.push({ type: operator, offset });
      offset += 2;
      continue;
    }

    if (character === '(' || character === ')' || character === ',') {
      tokens.push({ type: character, offset });
      offset += 1;
      continue;
    }

    if (character === "'") {
      const start = offset;
      let value = '';
      offset += 1;
      let closed = false;
      while (offset < source.length) {
        if (source[offset] !== "'") {
          value += source[offset];
          offset += 1;
          continue;
        }
        if (source[offset + 1] === "'") {
          value += "'";
          offset += 2;
          continue;
        }
        offset += 1;
        closed = true;
        break;
      }
      if (!closed) {
        throw syntaxError(source, start, 'Unterminated string literal');
      }
      tokens.push({ type: 'literal', value, offset: start });
      continue;
    }

    if (/[A-Za-z_]/u.test(character)) {
      const start = offset;
      do {
        offset += 1;
        while (
          offset < source.length &&
          /[A-Za-z0-9_-]/u.test(source.charAt(offset))
        ) {
          offset += 1;
        }
        if (source[offset] !== '.') {
          break;
        }
        offset += 1;
        if (!/[A-Za-z_]/u.test(source[offset] ?? '')) {
          throw syntaxError(source, offset, 'Expected a reference segment');
        }
      } while (offset < source.length);

      const value = source.slice(start, offset);
      if (value === 'true' || value === 'false') {
        tokens.push({
          type: 'literal',
          value: value === 'true',
          offset: start,
        });
      } else {
        tokens.push({ type: 'identifier', value, offset: start });
      }
      continue;
    }

    throw syntaxError(
      source,
      offset,
      `Unexpected character ${JSON.stringify(character)}`,
    );
  }

  tokens.push({ type: 'eof', offset: source.length });
  return { source, tokens };
}

class Parser {
  /**
   * @param {string} source
   * @param {Token[]} tokens
   */
  constructor(source, tokens) {
    this.source = source;
    this.tokens = tokens;
    this.index = 0;
  }

  current() {
    const token = this.tokens[this.index];
    if (token === undefined) {
      throw syntaxError(this.source, this.source.length, 'Expected a token');
    }
    return token;
  }

  /** @param {Token['type']} type */
  take(type) {
    if (this.current().type !== type) {
      return false;
    }
    this.index += 1;
    return true;
  }

  /**
   * @param {Token['type']} type
   * @param {string} message
   */
  expect(type, message) {
    if (!this.take(type)) {
      throw syntaxError(this.source, this.current().offset, message);
    }
  }

  parse() {
    const expression = this.parseOr();
    this.expect('eof', 'Expected the end of the condition');
    return expression;
  }

  /** @returns {Expression} */
  parseOr() {
    let expression = this.parseAnd();
    while (this.take('||')) {
      expression = {
        type: 'binary',
        operator: '||',
        left: expression,
        right: this.parseAnd(),
      };
    }
    return expression;
  }

  /** @returns {Expression} */
  parseAnd() {
    let expression = this.parseEquality();
    while (this.take('&&')) {
      expression = {
        type: 'binary',
        operator: '&&',
        left: expression,
        right: this.parseEquality(),
      };
    }
    return expression;
  }

  /** @returns {Expression} */
  parseEquality() {
    const left = this.parsePrimary();
    if (!this.take('==')) {
      return left;
    }
    return {
      type: 'binary',
      operator: '==',
      left,
      right: this.parsePrimary(),
    };
  }

  /** @returns {Expression} */
  parsePrimary() {
    const literal = this.current();
    if (literal.type === 'literal') {
      this.index += 1;
      return { type: 'literal', value: literal.value };
    }

    if (this.take('(')) {
      const expression = this.parseOr();
      this.expect(')', "Expected ')'");
      return expression;
    }

    const identifier = this.current();
    if (identifier.type !== 'identifier') {
      throw syntaxError(
        this.source,
        this.current().offset,
        'Expected an expression',
      );
    }
    this.index += 1;
    if (!this.take('(')) {
      return { type: 'reference', path: identifier.value.split('.') };
    }
    if (identifier.value.includes('.')) {
      throw syntaxError(
        this.source,
        identifier.offset,
        'Function names cannot be dotted',
      );
    }
    if (
      identifier.value !== 'always' &&
      identifier.value !== 'cancelled' &&
      identifier.value !== 'format'
    ) {
      throw syntaxError(
        this.source,
        identifier.offset,
        `Unsupported function ${JSON.stringify(identifier.value)}`,
      );
    }

    /** @type {Expression[]} */
    const args = [];
    if (!this.take(')')) {
      do {
        args.push(this.parseOr());
      } while (this.take(','));
      this.expect(')', "Expected ')' after function arguments");
    }
    if (
      (identifier.value === 'always' || identifier.value === 'cancelled') &&
      args.length !== 0
    ) {
      throw syntaxError(
        this.source,
        identifier.offset,
        `${identifier.value}() takes no arguments`,
      );
    }
    if (identifier.value === 'format' && args.length === 0) {
      throw syntaxError(
        this.source,
        identifier.offset,
        'format() needs a template',
      );
    }
    return { type: 'call', name: identifier.value, args };
  }
}

/**
 * @param {unknown} condition
 * @returns {Expression}
 */
export function parseJobCondition(condition) {
  if (typeof condition === 'boolean') {
    return { type: 'literal', value: condition };
  }
  if (typeof condition !== 'string' || condition.trim() === '') {
    throw new TypeError(
      'A job condition must be a non-empty string or boolean',
    );
  }
  const { source, tokens } = tokenize(condition);
  return new Parser(source, tokens).parse();
}

/**
 * @param {Expression} ast
 * @param {string} name
 * @returns {boolean}
 */
export function conditionCalls(ast, name) {
  if (ast === null || typeof ast !== 'object') {
    return false;
  }
  if (ast.type === 'call') {
    return (
      ast.name === name ||
      ast.args.some(argument => conditionCalls(argument, name))
    );
  }
  if (ast.type === 'binary') {
    return conditionCalls(ast.left, name) || conditionCalls(ast.right, name);
  }
  return false;
}

/**
 * @param {unknown} value
 * @returns {value is Fields}
 */
function isFields(value) {
  return value !== null && typeof value === 'object';
}

/**
 * @param {Fields} job
 * @returns {string[] | undefined}
 */
function normalizeNeeds(job) {
  if (job['needs'] === undefined) {
    return [];
  }
  /** @type {unknown[]} */
  const needs = Array.isArray(job['needs']) ? job['needs'] : [job['needs']];
  if (
    !needs.every(
      /** @returns {need is string} */
      need => typeof need === 'string' && need.length > 0,
    )
  ) {
    return undefined;
  }
  return needs;
}

/**
 * @param {Results} results
 * @param {string} jobId
 * @returns {unknown}
 */
function resultFor(results, jobId) {
  /** @type {unknown} */
  let value = MISSING;
  if (results instanceof Map) {
    if (results.has(jobId)) {
      value = results.get(jobId);
    }
  } else if (
    results !== null &&
    typeof results === 'object' &&
    Object.prototype.hasOwnProperty.call(results, jobId)
  ) {
    value = results[jobId];
  }
  if (
    isFields(value) &&
    Object.prototype.hasOwnProperty.call(value, 'result')
  ) {
    return value['result'];
  }
  return value;
}

// A result given as { result, outputs } exposes its outputs; a bare result
// string, or an output that was not given, stays MISSING.
/**
 * @param {Results} results
 * @param {string} jobId
 * @param {string} name
 */
function outputFor(results, jobId, name) {
  /** @type {unknown} */
  let value = MISSING;
  if (results instanceof Map) {
    if (results.has(jobId)) {
      value = results.get(jobId);
    }
  } else if (
    results !== null &&
    typeof results === 'object' &&
    Object.prototype.hasOwnProperty.call(results, jobId)
  ) {
    value = results[jobId];
  }
  const outputs = isFields(value) ? value['outputs'] : undefined;
  if (
    !isFields(outputs) ||
    !Object.prototype.hasOwnProperty.call(outputs, name) ||
    typeof outputs[name] !== 'string'
  ) {
    return MISSING;
  }
  return outputs[name];
}

/**
 * @param {Fields} workflow
 * @param {string} jobId
 */
function collectAncestors(workflow, jobId) {
  const jobs = workflow['jobs'];
  if (!isFields(jobs)) {
    return undefined;
  }
  /** @type {Set<string>} */
  const ancestors = new Set();
  /** @type {Set<string>} */
  const visiting = new Set();

  /**
   * @param {string} currentId
   * @returns {boolean}
   */
  const visit = currentId => {
    if (visiting.has(currentId)) {
      return false;
    }
    const job = jobs[currentId];
    if (!isFields(job)) {
      return false;
    }
    const needs = normalizeNeeds(job);
    if (needs === undefined) {
      return false;
    }
    visiting.add(currentId);
    for (const need of needs) {
      if (!Object.prototype.hasOwnProperty.call(jobs, need)) {
        return false;
      }
      if (!ancestors.has(need)) {
        ancestors.add(need);
        if (!visit(need)) {
          return false;
        }
      }
    }
    visiting.delete(currentId);
    return true;
  };

  return visit(jobId) ? ancestors : undefined;
}

/**
 * @param {string[]} path
 * @param {Environment} environment
 * @returns {unknown}
 */
function readReference(path, environment) {
  const [root, ...segments] = path;
  if (root === 'needs') {
    if (
      segments[0] === undefined ||
      !environment.directNeeds.has(segments[0])
    ) {
      return MISSING;
    }
    if (segments.length === 2 && segments[1] === 'result') {
      return resultFor(environment.results, segments[0]);
    }
    if (
      segments.length === 3 &&
      segments[1] === 'outputs' &&
      segments[2] !== undefined
    ) {
      return outputFor(environment.results, segments[0], segments[2]);
    }
    return MISSING;
  }
  if (root !== 'github' && root !== 'vars' && root !== 'inputs') {
    return MISSING;
  }

  let value = environment.context?.[root];
  for (const segment of segments) {
    if (
      !isFields(value) ||
      !Object.prototype.hasOwnProperty.call(value, segment)
    ) {
      return MISSING;
    }
    value = value[segment];
  }
  return value === undefined ? MISSING : value;
}

/**
 * @param {unknown} template
 * @param {unknown[]} values
 */
function githubFormat(template, values) {
  if (typeof template !== 'string' || values.includes(MISSING)) {
    return MISSING;
  }
  let missingArgument = false;
  const formatted = template.replace(
    /\{\{|\}\}|\{(\d+)\}/gu,
    (placeholder, index) => {
      if (placeholder === '{{') {
        return '{';
      }
      if (placeholder === '}}') {
        return '}';
      }
      const value = values[Number(index)];
      if (value === undefined) {
        missingArgument = true;
        return '';
      }
      return String(value);
    },
  );
  return missingArgument ? MISSING : formatted;
}

/**
 * @param {Expression} ast
 * @param {Environment} environment
 * @returns {unknown}
 */
function evaluateAst(ast, environment) {
  if (ast.type === 'literal') {
    return ast.value;
  }
  if (ast.type === 'reference') {
    return readReference(ast.path, environment);
  }
  if (ast.type === 'call') {
    if (ast.name === 'always') {
      return true;
    }
    if (ast.name === 'cancelled') {
      return environment.cancelled;
    }
    if (ast.name === 'format') {
      const [template, ...values] = ast.args.map(argument =>
        evaluateAst(argument, environment),
      );
      return githubFormat(template, values);
    }
    return MISSING;
  }
  if (ast.type !== 'binary') {
    return MISSING;
  }

  const left = evaluateAst(ast.left, environment);
  if (ast.operator === '&&') {
    return left !== MISSING && Boolean(left)
      ? evaluateAst(ast.right, environment)
      : false;
  }
  if (ast.operator === '||') {
    return left !== MISSING && Boolean(left)
      ? left
      : evaluateAst(ast.right, environment);
  }
  if (ast.operator === '==') {
    const right = evaluateAst(ast.right, environment);
    // GitHub expression string comparisons ignore case.
    if (typeof left === 'string' && typeof right === 'string') {
      return left.toLowerCase() === right.toLowerCase();
    }
    return left !== MISSING && right !== MISSING && left === right;
  }
  return MISSING;
}

/**
 * @param {{ workflow: unknown, jobId: string, results?: Results, context?: Fields, cancelled?: unknown }} options
 */
export function evaluateJobSchedule({
  workflow,
  jobId,
  results = {},
  context = {},
  cancelled = false,
}) {
  try {
    if (typeof cancelled !== 'boolean') {
      return false;
    }
    if (!isFields(workflow)) {
      return false;
    }
    const jobs = workflow['jobs'];
    if (!isFields(jobs)) {
      return false;
    }
    const job = jobs[jobId];
    if (!isFields(job)) {
      return false;
    }
    const directNeeds = normalizeNeeds(job);
    if (directNeeds === undefined) {
      return false;
    }

    /** @type {Expression} */
    const ast =
      job['if'] === undefined
        ? { type: 'literal', value: true }
        : parseJobCondition(job['if']);
    const hasStatusFunction = [...STATUS_FUNCTIONS].some(name =>
      conditionCalls(ast, name),
    );
    const ancestors = collectAncestors(workflow, jobId);
    if (ancestors === undefined) {
      return false;
    }
    if (
      !hasStatusFunction &&
      (cancelled ||
        [...ancestors].some(
          ancestor => resultFor(results, ancestor) !== 'success',
        ))
    ) {
      return false;
    }

    const value = evaluateAst(ast, {
      context,
      directNeeds: new Set(directNeeds),
      results,
      cancelled,
    });
    return value !== MISSING && Boolean(value);
  } catch {
    return false;
  }
}
