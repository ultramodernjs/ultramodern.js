import { parseArgs } from 'node:util';
import { matchingBehaviors, selectBehaviors } from './core/behaviors.mjs';

const help = `Usage
  node scripts/behavior-verifier/preflight.mjs [options]
  node scripts/behavior-verifier/preflight.mjs --list [--suite <dir>] [--behavior <text>] [--format json|text|md]

Options
  --suite <dir>        Directory of .md and .json pairs (default: tests/behaviors/).
                       ID is the relative path without the extension, e.g. builder/disable-html.
  --behavior <text>    Prefer an exact ID, otherwise match ID or title substrings.
                       Verification of an exact ID reads only its contract and binding.
  --list               Read the full suite and list contracts with their current hosts,
                       including unbound behaviors. Apply --behavior after loading.
  --scan-integration   Inventory all integration hosts instead of running Gate 0.
                       Do not combine with --list. Findings are not gate failures.
  --format json|text   Print one JSON report (default) or a readable summary.
                       List mode also accepts md for a Markdown overview table.
  -h, --help           Print this help without loading the suite.
  Without --list or --scan-integration, run Gate 0: check paths, test selection,
  isolation, controls and matrix variants without starting the app.
  CLI paths resolve against cwd. Binding app, test and fixture paths remain
  relative to the repo root. See verify.mjs --help for the binding schema.

Exit codes
  0  Gate 0 passed, inventory completed or help printed.
  1  Gate 0 failed, input was invalid or the command could not complete.

Examples (from the repo root)
  node scripts/behavior-verifier/preflight.mjs --behavior builder/disable-html
  node scripts/behavior-verifier/preflight.mjs --list --format md
  node scripts/behavior-verifier/preflight.mjs --scan-integration --format text`;

/**
 * @param {ReturnType<typeof import('./modern/suite-paths.mjs').loadSuite>} suite
 * @param {string} [pattern]
 */
function listSuite({ behaviors, bindings }, pattern) {
  const entries = matchingBehaviors(behaviors, pattern).map(
    ({ id, title, form, must, mustNot }) => ({
      id,
      title,
      form,
      must,
      mustNot,
      appDir: bindings[title]?.modern?.appDir ?? null,
      testFile: bindings[title]?.modern?.testFile ?? null,
    }),
  );
  return { ok: true, count: entries.length, behaviors: entries };
}
/** @param {ReturnType<typeof listSuite>} result */
function formatList({ behaviors }) {
  /** @param {string | null} value */
  const cell = value =>
    (value ?? '—').replace(/(\\*)\|/g, '$1$1\\|').replaceAll('\n', '<br>');
  return [
    '| ID | 要验证的行为 | 必须做到的 | 绝不能出现的 | 适用形态 | 当前宿主 (appDir) |',
    '| --- | --- | --- | --- | --- | --- |',
    ...behaviors.map(
      ({ id, title, must, mustNot, form, appDir }) =>
        `| ${[id, title, must, mustNot, form, appDir].map(cell).join(' | ')} |`,
    ),
  ].join('\n');
}

let format = 'json';
async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', default: false, short: 'h' },
      suite: { type: 'string' },
      behavior: { type: 'string' },
      format: { type: 'string', default: 'json' },
      'scan-integration': { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
    },
  });
  if (values.help) return help;
  const formats = values.list ? ['json', 'text', 'md'] : ['json', 'text'];
  if (!formats.includes(values.format))
    throw new Error(`Expected --format ${formats.join('|')}`);
  format = values.format;
  if (values.behavior === '') throw new Error('Expected non-empty --behavior');
  const scan = values['scan-integration'];
  if (values.list && scan)
    throw new Error('Do not combine --list with --scan-integration');

  const { loadSuite } = await import('./modern/suite-paths.mjs');
  if (values.list) {
    const result = listSuite(loadSuite(values), values.behavior);
    return format === 'json' ? JSON.stringify(result) : formatList(result);
  }
  const {
    formatIntegrationScan,
    formatPreflight,
    preflightBindings,
    scanIntegrationCompatibility,
  } = await import('./modern/preflight.mjs');
  const { repo } = await import('./modern/workspace.mjs');
  if (scan) {
    const result = scanIntegrationCompatibility(repo, values);
    return format === 'json'
      ? JSON.stringify(result)
      : formatIntegrationScan(result);
  }
  const { behaviors, bindings } = loadSuite(values, values.behavior);
  const result = await preflightBindings(
    selectBehaviors(behaviors, bindings, values.behavior),
    bindings,
  );
  if (!result.ok) process.exitCode = 1;
  return format === 'json' ? JSON.stringify(result) : formatPreflight(result);
}

let report;
try {
  report = await main();
} catch (cause) {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  process.exitCode = 1;
  if (format === 'json') {
    report = JSON.stringify({ ok: false, error: error.message });
  } else {
    process.stderr.write(`${error.message}\n`);
  }
}
if (report !== undefined) process.stdout.write(`${report}\n`);
