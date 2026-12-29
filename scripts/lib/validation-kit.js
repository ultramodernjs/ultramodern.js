/**
 * Shared validation helpers for the scripts/ gate validators.
 *
 * Plain Node, zero dependencies, CommonJS so every validator (node + bun)
 * can require it without a build step. Keep error messages stable: several
 * validator test suites assert on them.
 */
const fs = require('fs');
const path = require('path');
const { readJsonFile } = require('./fs-kit');

/**
 * Placeholder tokens rejected by gate validators. Union of the historical
 * gate-validator lists.
 */
const PLACEHOLDER_VALUES = new Set([
  'tbd',
  'todo',
  'pending',
  'unknown',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'changeme',
  'to-be-filled',
]);

/**
 * @param {string} filePath
 * @param {{ label?: string }} [options]
 */
const ensureFileExists = (filePath, { label = 'Required file' } = {}) => {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} does not exist: ${filePath}`);
  }
};

/**
 * @param {string} value
 * @param {string} [baseDir]
 */
const resolvePath = (value, baseDir = process.cwd()) =>
  path.resolve(baseDir, value);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isPlainObject = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** @type {(value: unknown, label: string) => void} */
const assertPlainObject = (value, label) => {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
};

/** @type {(value: unknown, label: string) => void} */
const assertNonEmptyString = (value, label) => {
  if (typeof value !== 'string' || value.trim() !== value || value === '') {
    throw new Error(`${label} must be a non-empty trimmed string`);
  }
};

/** @type {(value: unknown, context: string) => asserts value is Record<string, unknown>} */
const ensureObject = (value, context) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${context} must be an object`);
  }
};

/** @type {(value: unknown, context: string) => asserts value is unknown[]} */
const ensureArray = (value, context) => {
  if (!Array.isArray(value)) {
    throw new Error(`${context} must be an array`);
  }
};

/** @type {(value: unknown, context: string) => asserts value is [unknown, ...unknown[]]} */
const ensureNonEmptyArray = (value, context) => {
  ensureArray(value, context);
  if (value.length === 0) {
    throw new Error(`${context} must not be empty`);
  }
};

/** @type {(value: unknown, context: string) => asserts value is string} */
const ensureString = (value, context) => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${context} must be a non-empty string`);
  }
};

/** @type {(value: unknown, context: string) => asserts value is boolean} */
const ensureBoolean = (value, context) => {
  if (typeof value !== 'boolean') {
    throw new Error(`${context} must be a boolean`);
  }
};

/** @type {(value: unknown, context: string) => asserts value is number} */
const ensureInteger = (value, context) => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${context} must be a non-negative integer`);
  }
};

/** @type {(value: unknown, context: string) => asserts value is number} */
const ensurePositiveInteger = (value, context) => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${context} must be a positive integer`);
  }
};

/**
 * Possibly-empty array whose items must all be non-empty strings.
 * @type {(value: unknown, context: string) => asserts value is string[]}
 */
const ensureStringArray = (value, context) => {
  ensureArray(value, context);
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`${context} must contain non-empty string values`);
    }
  }
};

/**
 * Non-empty array whose items must all be non-empty strings, with indexed
 * error messages (mv-lane-policy style).
 * @type {(value: unknown, context: string) => asserts value is [string, ...string[]]}
 */
const ensureNonEmptyStringArray = (value, context) => {
  ensureNonEmptyArray(value, context);
  value.forEach((item, index) => ensureString(item, `${context}[${index}]`));
};

/**
 * @param {readonly unknown[]} items
 * @param {string} context
 */
const ensureUniqueIds = (items, context) => {
  const seen = new Set();
  items.forEach((item, index) => {
    ensureObject(item, `${context}[${index}]`);
    ensureString(item['id'], `${context}[${index}].id`);
    if (seen.has(item['id'])) {
      throw new Error(`${context} contains duplicate id "${item['id']}"`);
    }
    seen.add(item['id']);
  });
};

/**
 * @param {unknown} value
 */
const normalizeIdentifier = value => String(value).trim().toLowerCase();

/**
 * @param {unknown} value
 */
const isPlaceholderValue = value => {
  const normalized = normalizeIdentifier(value);
  return (
    PLACEHOLDER_VALUES.has(normalized) ||
    /^tbd\b/.test(normalized) ||
    /^todo\b/.test(normalized)
  );
};

/** @type {(value: unknown, context: string) => asserts value is string} */
const ensureNonPlaceholderString = (value, context) => {
  ensureString(value, context);
  if (isPlaceholderValue(value)) {
    throw new Error(`${context} must not use placeholder value "${value}"`);
  }
};

/**
 * @param {{ actual: unknown, expected: unknown, label: string }} version
 */
const ensureSchemaVersion = ({ actual, expected, label }) => {
  if (actual !== expected) {
    throw new Error(
      `Unsupported ${label} schemaVersion: ${String(actual)}. Expected ${String(
        expected,
      )}.`,
    );
  }
};

/**
 * @param {string} value
 */
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

module.exports = {
  PLACEHOLDER_VALUES,
  assertNonEmptyString,
  assertPlainObject,
  ensureArray,
  ensureBoolean,
  ensureFileExists,
  ensureInteger,
  ensureNonEmptyArray,
  ensureNonEmptyStringArray,
  ensureNonPlaceholderString,
  ensureObject,
  ensurePositiveInteger,
  ensureSchemaVersion,
  ensureString,
  ensureStringArray,
  ensureUniqueIds,
  escapeRegExp,
  isPlaceholderValue,
  isPlainObject,
  normalizeIdentifier,
  readJsonFile,
  resolvePath,
};
