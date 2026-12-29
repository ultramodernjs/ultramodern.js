import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

type OxlintRuleConfig =
  | string
  | readonly [
      string,
      {
        readonly [key: string]: unknown;
      },
    ];

type OxlintRules = {
  readonly [ruleName: string]: OxlintRuleConfig;
};

type OxlintRulesOptions = {
  readonly cwd: string;
  readonly targets: readonly string[];
  readonly rules: OxlintRules;
};

type OxlintRulesResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

const packageNames = new Set([
  '@modern-js/code-tools',
  '@bleedingdev/modern-js-code-tools',
]);

const resolveExistingPath = (
  candidates: readonly string[],
): string | undefined => candidates.find(candidate => fs.existsSync(candidate));

const findPackageRoot = (): string => {
  let directory = path.dirname(fileURLToPath(import.meta.url));

  while (directory !== path.dirname(directory)) {
    const packageJsonPath = path.join(directory, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      try {
        const packageJson = JSON.parse(
          fs.readFileSync(packageJsonPath, 'utf-8'),
        );
        if (packageNames.has(packageJson.name)) {
          return directory;
        }
      } catch {
        return directory;
      }
    }
    directory = path.dirname(directory);
  }

  throw new Error('Unable to resolve @modern-js/code-tools package root.');
};

const resolvePluginPath = (): string => {
  const root = findPackageRoot();
  const sourcePluginPath = path.join(root, 'src/oxlint-plugin.ts');
  const pluginPath = resolveExistingPath([
    sourcePluginPath,
    path.join(root, 'dist/esm-node/oxlint-plugin.mjs'),
    path.join(root, 'dist/esm-node/oxlint-plugin.js'),
    path.join(root, 'dist/esm/oxlint-plugin.mjs'),
    path.join(root, 'dist/esm/oxlint-plugin.js'),
    path.join(root, 'dist/cjs/oxlint-plugin.js'),
    path.join(root, 'dist/cjs/oxlint-plugin.cjs'),
  ]);

  if (pluginPath === undefined || pluginPath === '') {
    throw new Error('Unable to resolve @modern-js/code-tools Oxlint plugin.');
  }

  return pluginPath;
};

const resolveOxlintBin = (): string => {
  const packageJsonPath = require.resolve('oxlint/package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
  const binRelativePath =
    typeof packageJson.bin === 'string'
      ? packageJson.bin
      : packageJson.bin?.oxlint;

  if (!Boolean(binRelativePath)) {
    throw new Error('Unable to resolve oxlint binary.');
  }

  return path.join(path.dirname(packageJsonPath), binRelativePath);
};

const existingTargets = (cwd: string, targets: readonly string[]): string[] =>
  targets
    .map(target => path.resolve(cwd, target))
    .filter(target => fs.existsSync(target));

export const runOxlintRules = ({
  cwd,
  targets,
  rules,
}: OxlintRulesOptions): OxlintRulesResult => {
  const resolvedTargets = existingTargets(cwd, targets);
  if (resolvedTargets.length === 0) {
    return {
      exitCode: 0,
      stdout: '',
      stderr: '',
    };
  }

  const pluginPath = resolvePluginPath();
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'modern-code-tools-oxlint-'),
  );
  const configPath = path.join(tempDir, 'oxlint.config.mjs');
  const adapterPath = path.join(tempDir, 'oxlint-plugin.mjs');

  try {
    // Native import(CJS) exposes the build's exports object, not its default
    // plugin. Normalize at our CLI boundary, not in consumer configurations.
    fs.writeFileSync(
      adapterPath,
      `import plugin from ${JSON.stringify(pathToFileURL(pluginPath).href)};
export default plugin.rules ? plugin : plugin.default;
`,
      'utf-8',
    );
    fs.writeFileSync(
      configPath,
      `export default {
  categories: { correctness: 'off' },
  jsPlugins: [${JSON.stringify(adapterPath)}],
  rules: ${JSON.stringify(rules, null, 2)}
};
`,
      'utf-8',
    );
    const result = spawnSync(
      process.execPath,
      [
        resolveOxlintBin(),
        ...resolvedTargets,
        '--config',
        configPath,
        '--format',
        'default',
        '--quiet',
        '--disable-nested-config',
        '--ignore-pattern=**/{.modern,.modernjs,.output,dist,node_modules}/**',
        '--ignore-pattern=**/*.d.ts',
        '--no-error-on-unmatched-pattern',
      ],
      {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.error?.message ?? result.stderr ?? '',
    };
  } finally {
    fs.rmSync(tempDir, {
      recursive: true,
      force: true,
    });
  }
};

export const printOxlintOutput = ({
  stdout,
  stderr,
}: OxlintRulesResult): void => {
  if (Boolean(stdout)) {
    process.stdout.write(stdout);
  }
  if (Boolean(stderr)) {
    process.stderr.write(stderr);
  }
};
