import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveCreatePackageRoot } from '../create-package-root';
import { normalizePath } from './naming';
import type { JsonValue } from './types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const createPackageRoot = resolveCreatePackageRoot(__dirname);
export const workspaceTemplateDir = path.join(
  createPackageRoot,
  'template-workspace',
);
const fileTemplatesDir = path.join(createPackageRoot, 'templates');
// Unlike the published workspace config, generation also preformats JSON.
const workspaceOxfmtIgnorePatterns = [
  '.agents',
  '.codex/skills',
  '.output',
  'dist',
  'node_modules',
  'repos/**',
  '.modern',
  '.modernjs',
  '**/modern-tanstack/**',
  '**/routeTree.gen.*',
  '**/src/routes/ultramodern-route-metadata.ts',
];
const formattableExtensions = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.json',
  '.jsonc',
  '.jsx',
  '.mjs',
  '.mts',
  '.md',
  '.mdx',
  '.ts',
  '.tsx',
  '.yaml',
  '.yml',
]);

export function readFileTemplate(relativePath: string): string {
  return fs.readFileSync(path.join(fileTemplatesDir, relativePath), 'utf-8');
}

export function renderFileTemplate(
  relativePath: string,
  data: Record<string, string>,
): string {
  return renderTemplate(readFileTemplate(`${relativePath}.handlebars`), data);
}

function assertSafeRelativePath(relativePath: string) {
  if (
    relativePath.length === 0 ||
    path.isAbsolute(relativePath) ||
    relativePath.split(/[\\/]+/).includes('..')
  ) {
    throw new Error(`Unsafe workspace template path: ${relativePath}`);
  }
}

function isPathInsideRoot(root: string, targetPath: string): boolean {
  const relativePath = path.relative(root, targetPath);
  return (
    relativePath === '' ||
    (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
  );
}

function findExistingAncestor(targetPath: string): string | undefined {
  let currentPath = targetPath;

  while (!fs.existsSync(currentPath)) {
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return undefined;
    }
    currentPath = parentPath;
  }

  return currentPath;
}

function ensureInsideRoot(root: string, targetPath: string) {
  const absoluteRoot = path.resolve(root);
  const absoluteTargetPath = path.resolve(targetPath);

  if (!isPathInsideRoot(absoluteRoot, absoluteTargetPath)) {
    throw new Error(`Refusing to write outside workspace root: ${targetPath}`);
  }

  if (!fs.existsSync(absoluteRoot)) {
    return;
  }

  const existingAncestor = findExistingAncestor(absoluteTargetPath);
  if (existingAncestor === undefined) {
    return;
  }

  const rootRealPath = fs.realpathSync.native(absoluteRoot);
  const ancestorRealPath = fs.realpathSync.native(existingAncestor);
  const unresolvedRelativePath = path.relative(
    existingAncestor,
    absoluteTargetPath,
  );
  const resolvedTargetPath = path.resolve(
    ancestorRealPath,
    unresolvedRelativePath,
  );

  if (!isPathInsideRoot(rootRealPath, resolvedTargetPath)) {
    throw new Error(`Refusing to write outside workspace root: ${targetPath}`);
  }
}

export function writeFile(
  targetDir: string,
  relativePath: string,
  content: string,
) {
  assertSafeRelativePath(relativePath);
  const filePath = path.join(targetDir, relativePath);
  ensureInsideRoot(targetDir, filePath);
  if (fs.existsSync(filePath)) {
    throw new Error(
      `Refusing to overwrite generated workspace file: ${relativePath}`,
    );
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

export function writeFileReplacing(
  targetDir: string,
  relativePath: string,
  content: string,
) {
  assertSafeRelativePath(relativePath);
  const filePath = path.join(targetDir, relativePath);
  ensureInsideRoot(targetDir, filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

export function writeJson(
  targetDir: string,
  relativePath: string,
  value: JsonValue,
) {
  writeFile(targetDir, relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function formatGeneratedSourceCandidates(
  sources: readonly (readonly [relativePath: string, source: string])[],
  formattingWorkspaceRoot?: string,
) {
  if (
    formattingWorkspaceRoot !== undefined &&
    formattingWorkspaceRoot.length > 0
  ) {
    const oxfmtBin = resolveOxfmtBin();
    return sources.map(([relativePath, source]) => {
      assertSafeRelativePath(relativePath);
      if (!formattableExtensions.has(path.extname(relativePath))) return source;
      // stdin preserves the original filename for Oxfmt's native config,
      // nested override and module resolution without writing consumer files.
      const result = spawnSync(
        process.execPath,
        [
          oxfmtBin,
          '--threads=1',
          '--stdin-filepath',
          path.resolve(formattingWorkspaceRoot, relativePath),
        ],
        {
          cwd: formattingWorkspaceRoot,
          input: source,
          encoding: 'utf-8',
          env: { ...process.env, FORCE_COLOR: '0' },
        },
      );
      if (result.status !== 0) {
        const detail = [
          result.error?.message,
          result.stderr?.trim(),
          result.stdout?.trim(),
        ]
          .filter(Boolean)
          .join('\n');
        throw new Error(
          ['Failed to format generated UltraModern workspace output.', detail]
            .filter(Boolean)
            .join('\n'),
        );
      }
      return result.stdout;
    });
  }
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'ultramodern-format-'),
  );
  try {
    sources.forEach(([relativePath, source]) =>
      writeFileReplacing(temporaryRoot, relativePath, source),
    );
    const relativePaths = sources.map(([relativePath]) => relativePath);
    formatGeneratedWorkspaceFiles(temporaryRoot, relativePaths);
    return relativePaths.map(relativePath =>
      fs.readFileSync(path.join(temporaryRoot, relativePath), 'utf-8'),
    );
  } finally {
    fs.rmSync(temporaryRoot, { force: true, recursive: true });
  }
}

export function formatGeneratedWorkspaceFiles(
  targetDir: string,
  relativePaths?: readonly string[],
) {
  // Oxfmt matches discovered files against the config directory.
  const workspaceRoot = fs.realpathSync(targetDir);
  const targets =
    relativePaths === undefined
      ? ['.']
      : relativePaths
          .filter(relativePath =>
            formattableExtensions.has(path.extname(relativePath)),
          )
          .map(relativePath => path.resolve(workspaceRoot, relativePath));

  if (targets.length === 0) return;

  const oxfmtBin = resolveOxfmtBin();
  const oxfmtConfigPath = writePreformatConfig(workspaceRoot);
  try {
    const result = spawnSync(
      process.execPath,
      [
        oxfmtBin,
        // Keep Oxfmt's external formatter worker pool bounded for small batches.
        '--threads=1',
        '--config',
        oxfmtConfigPath,
        '--no-error-on-unmatched-pattern',
        ...targets,
      ],
      {
        cwd: workspaceRoot,
        encoding: 'utf-8',
        env: {
          ...process.env,
          FORCE_COLOR: '0',
        },
      },
    );

    if (result.status !== 0) {
      const detail = [result.stderr.trim(), result.stdout.trim()]
        .filter(Boolean)
        .join('\n');
      throw new Error(
        ['Failed to format generated UltraModern workspace output.', detail]
          .filter(Boolean)
          .join('\n'),
      );
    }
  } finally {
    fs.rmSync(oxfmtConfigPath, { force: true });
  }
}

function writePreformatConfig(targetDir: string) {
  // Oxfmt resolves ignorePatterns relative to the config file, not cwd.
  const configName = `.ultramodern-preformat-${randomUUID()}.mjs`;
  const configPath = path.resolve(targetDir, configName);
  const oxfmtUrl = pathToFileURL(resolveOxfmtEntry()).href;
  const ultraciteConfigUrl = pathToFileURL(resolveUltraciteOxfmtConfig()).href;
  fs.writeFileSync(
    configPath,
    [
      `import { defineConfig } from ${JSON.stringify(oxfmtUrl)};`,
      `import ultracite from ${JSON.stringify(ultraciteConfigUrl)};`,
      '',
      'export default defineConfig({',
      '  ...ultracite,',
      '  ignorePatterns: [',
      `    ${JSON.stringify(configName)},`,
      ...workspaceOxfmtIgnorePatterns.map(
        pattern => `    ${JSON.stringify(pattern)},`,
      ),
      '  ],',
      '  printWidth: 120,',
      '  singleQuote: true,',
      "  trailingComma: 'all',",
      '});',
      '',
    ].join('\n'),
    { encoding: 'utf-8', flag: 'wx' },
  );
  return configPath;
}

function resolveOxfmtBin() {
  const packageJsonPath = require.resolve('oxfmt/package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as {
    bin?: string | Record<string, string>;
  };
  const binPath =
    typeof packageJson.bin === 'string'
      ? packageJson.bin
      : packageJson.bin?.['oxfmt'];

  if (typeof binPath !== 'string' || binPath.length === 0) {
    throw new Error('Unable to resolve oxfmt binary from package metadata.');
  }

  return path.join(path.dirname(packageJsonPath), binPath);
}

function resolveOxfmtEntry() {
  return require.resolve('oxfmt');
}

function resolveUltraciteOxfmtConfig() {
  return require.resolve('ultracite/oxfmt');
}

export function renderTemplate(
  template: string,
  data: Record<string, string>,
): string {
  return template
    .replaceAll('\r\n', '\n')
    .replace(/\{\{(\w+)\}\}/g, (match, key) => data[key] ?? match);
}

function collectTemplateFiles(dir: string): string[] {
  const files: string[] = [];

  function collect(currentDir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        collect(entryPath);
      } else if (entry.isFile()) {
        files.push(normalizePath(path.relative(dir, entryPath)));
      }
    }
  }

  collect(dir);
  return files;
}

export function copyRootTemplate(
  targetDir: string,
  data: Record<string, string>,
  excludedRelativePaths: ReadonlySet<string> = new Set(),
) {
  for (const relativePath of collectTemplateFiles(workspaceTemplateDir)) {
    if (excludedRelativePaths.has(relativePath)) {
      continue;
    }
    const sourcePath = path.join(workspaceTemplateDir, relativePath);
    const outputPath = relativePath.replace(/\.handlebars$/, '');
    const content = relativePath.endsWith('.handlebars')
      ? renderTemplate(fs.readFileSync(sourcePath, 'utf-8'), data)
      : fs.readFileSync(sourcePath, 'utf-8');
    writeFile(targetDir, outputPath, content);
  }
}

export function readJsonFile(filePath: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

export function writeJsonFile(filePath: string, value: JsonValue) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}
