/**
 * Shared CLI parsing helpers for fork-owned scripts.
 *
 * Thin wrapper around node:util parseArgs that preserves the historical
 * script conventions: unknown options say "Unknown argument: X", and
 * individual callers decide whether bare "--" is ignored and whether a
 * missing value is rejected by parsing or left for downstream validation.
 */
const { parseArgs: nodeParseArgs } = require('node:util');

/**
 * @typedef {{ key?: string, multiple?: boolean, requiredValue?: boolean, short?: string, type?: 'string' | 'boolean' }} CliOption
 * @typedef {Record<string, string | boolean | null | undefined | (string | undefined)[]>} CliValues
 */

/**
 * @param {CliValues} defaults
 * @returns {CliValues}
 */
const cloneDefaults = defaults =>
  Object.fromEntries(
    Object.entries(defaults || {}).map(([key, value]) => [
      key,
      Array.isArray(value) ? [...value] : value,
    ]),
  );

/** @param {Record<string, CliOption>} options */
const normalizeOptions = options =>
  Object.fromEntries(
    Object.entries(options).map(([name, option]) => [
      name,
      {
        key: option.key || name,
        multiple: Boolean(option.multiple),
        requiredValue: option.requiredValue !== false,
        short: option.short,
        type: option.type || 'string',
      },
    ]),
  );

/**
 * @param {ReturnType<typeof normalizeOptions>} options
 * @returns {import('node:util').ParseArgsOptionsConfig}
 */
const toNodeOptions = options =>
  Object.fromEntries(
    Object.entries(options).map(([name, option]) => [
      name,
      {
        type: /** @type {const} */ ('boolean'),
        ...(Boolean(option.short) ? { short: option.short } : {}),
      },
    ]),
  );

/** @param {{ parsed: CliValues, spec: ReturnType<typeof normalizeOptions>[string], value: string | undefined }} input */
const assignValue = ({ parsed, spec, value }) => {
  if (spec.multiple) {
    const entries = parsed[spec.key];
    if (!Array.isArray(entries)) {
      throw new TypeError(`Repeated option ${spec.key} requires an array default`);
    }
    entries.push(value);
    return;
  }
  parsed[spec.key] = value;
};

/**
 * @template {CliOption} Spec
 * @typedef {Spec extends { requiredValue: false } ? string | undefined : string} OptionText
 * @typedef {Spec extends { type: 'boolean' } ? true : Spec extends { multiple: true } ? OptionText<Spec>[] : OptionText<Spec>} OptionValue
 */

/**
 * @template {Record<string, CliOption>} Options
 * @typedef {{ [Name in keyof Options as Options[Name] extends { key: infer K extends string } ? K : Name]: OptionValue<Options[Name]> }} OptionValues
 */

/**
 * @template {string} Key
 * @template {Record<string, CliOption & { key?: Key }>} Options
 * @template {CliValues} [Defaults={}]
 * @overload
 * @param {string[]} argv
 * @param {{ defaults?: Defaults, ignoreTerminator?: boolean, options: Options }} config
 * @returns {{ [K in keyof Defaults | keyof OptionValues<Options>]: (K extends keyof Defaults ? Defaults[K] : undefined) | (K extends keyof OptionValues<Options> ? OptionValues<Options>[K] : never) }}
 */
/**
 * @param {string[]} argv
 * @param {{ defaults?: CliValues, ignoreTerminator?: boolean, options: Record<string, CliOption> }} config
 * @returns {CliValues}
 */
function parseCliArgs(
  argv,
  { defaults = {}, ignoreTerminator = false, options },
) {
  const normalizedOptions = normalizeOptions(options);
  const parsed = cloneDefaults(defaults);
  const consumed = new Set();
  const { tokens } = nodeParseArgs({
    args: argv,
    allowPositionals: true,
    options: toNodeOptions(normalizedOptions),
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (consumed.has(token.index)) {
      continue;
    }

    if (token.kind === 'option-terminator') {
      if (ignoreTerminator) {
        continue;
      }
      throw new Error('Unknown argument: --');
    }

    if (token.kind === 'positional' && ignoreTerminator && token.index > 0) {
      const previousTerminator = tokens.some(
        item => item.kind === 'option-terminator' && item.index < token.index,
      );
      if (previousTerminator && token.value.startsWith('--')) {
        const retryArgv = argv.filter((_, index) =>
          tokens.every(
            item => item.kind !== 'option-terminator' || item.index !== index,
          ),
        );
        return parseCliArgs(retryArgv, { defaults, ignoreTerminator, options });
      }
    }

    if (token.kind !== 'option') {
      throw new Error(`Unknown argument: ${token.value}`);
    }

    const spec = normalizedOptions[token.name];
    if (spec === undefined) {
      const rawArgument = token.inlineValue === true
        ? `${token.rawName}=${token.value}`
        : token.rawName;
      throw new Error(`Unknown argument: ${rawArgument}`);
    }

    if (spec.type === 'boolean') {
      if (token.inlineValue === true) {
        throw new Error(`Unknown argument: ${token.rawName}=${token.value}`);
      }
      parsed[spec.key] = true;
      continue;
    }

    let value = token.value;
    if (token.inlineValue !== true) {
      const valueIndex = token.index + 1;
      value = argv[valueIndex];
      if (value === undefined) {
        if (spec.requiredValue) {
          throw new Error(`${token.rawName} requires a value`);
        }
        value = undefined;
      } else if (value === '' && spec.requiredValue) {
        throw new Error(`${token.rawName} requires a value`);
      } else {
        consumed.add(valueIndex);
      }
    }

    assignValue({
      parsed,
      spec,
      value,
    });
  }

  return parsed;
}

/**
 * @param {string[]} argv
 * @param {string[]} valueOptions
 */
const rejectInlineOptionValues = (argv, valueOptions) => {
  const prefixes = valueOptions.map(option => `${option}=`);
  for (const arg of argv) {
    if (prefixes.some(prefix => arg.startsWith(prefix))) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
};

module.exports = {
  parseCliArgs,
  rejectInlineOptionValues,
};
