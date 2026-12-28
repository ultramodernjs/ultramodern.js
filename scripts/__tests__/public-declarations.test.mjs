import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tsgoInvocation from '../lib/tsgo-invocation.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { TMPDIR } = process.env;
const temp = mkdtempSync(join(TMPDIR ?? root, 'public-declarations-'));
const modules = join(temp, 'node_modules');
/**
 * @param {string} file
 * @returns {{ name: string, types?: string, publishConfig?: {types?: string}, dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }}
 */
const manifest = file => JSON.parse(readFileSync(file, 'utf8'));
/** @type {Map<string, string>} */
const packages = new Map();
/** @type {Set<string>} */
const declared = new Set();

/**
 * @param {string} directory
 */
function discover(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    if (
      !item.isDirectory() ||
      ['node_modules', 'dist', 'compiled', '.git'].includes(item.name)
    )
      continue;
    const child = join(directory, item.name);
    if (existsSync(join(child, 'package.json')))
      packages.set(manifest(join(child, 'package.json')).name, child);
    else discover(child);
  }
}
/**
 * @param {string} name
 * @param {string} target
 */
function link(name, target) {
  const dest = join(modules, name);
  if (existsSync(dest)) return;
  mkdirSync(dirname(dest), { recursive: true });
  symlinkSync(target, dest, 'dir');
}
/**
 * @param {string} name
 */
function stage(name) {
  if (declared.has(name)) return;
  declared.add(name);
  const source = packages.get(name);
  assert.ok(source, `Missing built framework package ${name}`);
  const dest = join(modules, name);
  cpSync(source, dest, {
    recursive: true,
    filter(file) {
      const part = file.slice(source.length).split('/');
      if (
        part.some(item =>
          ['node_modules', '.git', 'tests', 'docs', 'doc_build'].includes(item),
        )
      )
        return false;
      return (
        statSync(file).isDirectory() ||
        /(?:\.d\.[cm]?ts|package\.json)$/.test(file)
      );
    },
  });
  const pkg = manifest(join(source, 'package.json'));
  if (pkg.publishConfig?.types !== undefined && pkg.publishConfig.types !== '')
    pkg.types = pkg.publishConfig.types;
  writeFileSync(join(dest, 'package.json'), JSON.stringify(pkg));
  for (const dep of Object.keys({
    ...pkg.dependencies,
    ...pkg.peerDependencies,
  })) {
    if (packages.has(dep)) stage(dep);
    else if (existsSync(join(source, 'node_modules', dep)))
      link(dep, realpathSync(join(source, 'node_modules', dep)));
  }
}
/**
 * @param {string} file
 */
function compile(file) {
  const invocation = tsgoInvocation.createTsgoInvocation({
    requireFrom: createRequire(import.meta.url),
    args: [
      '--ignoreConfig',
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      'false',
      '--module',
      'esnext',
      '--moduleResolution',
      'bundler',
      '--target',
      'esnext',
      '--types',
      'node',
      '--typeRoots',
      join(modules, '@types'),
      file,
    ],
  });
  const result = spawnSync(invocation.command, invocation.argv, {
    cwd: temp,
    encoding: 'utf8',
    timeout: 120000,
    shell: invocation.shell,
  });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}
const source = `import { chokidar, inquirer, lodash, upath } from '@modern-js/utils';
import { defineConfig } from '@modern-js/app-tools';
import type { AppUserConfig } from '@modern-js/ultramodern-app-tools';
const watcher = chokidar.watch('src/**/*.ts');
watcher.add(['src/**/*.tsx']).unwatch('src/generated/**');
const closed: Promise<void> = watcher.close();
const answer: Promise<{ name: string }> = inquirer.prompt<{ name: string }>([{ type: 'input', name: 'name', message: 'Name' }]);
const prompt = new inquirer.ui.Prompt({}, {});
const values: string[] = lodash.map([{ name: 'yes' }], item => item.name);
const weak = new WeakMap<symbol, string>();
weak.set(Symbol(), 'valid modern weak key');
const normalized: string = upath.win32.normalize('a/b');
defineConfig({ tools: { sass: { api: 'modern', sassOptions: { style: 'compressed' }, additionalData: (content, context) => String(content) + context.resourcePath } }, output: { svgDefaultExport: 'component' } });
defineConfig({ tools: { sass: { api: 'legacy', sassOptions: { outputStyle: 'compressed', includePaths: ['src'] } } }, output: { svgDefaultExport: 'url' } });
const compressed: AppUserConfig = { tools: { minifyCss: options => { options.parallel = 2; options.warningsFilter = (warning, file) => file.endsWith('.css'); return options; } }, output: { precompress: { gzip: { threshold: 1024, filename: data => String(data.filename) + '.gz', compressionOptions: { level: 6 } }, brotli: false } } };
void compressed;
const svgr: AppUserConfig = { tools: { svgr: { svgrOptions: { exportType: 'default', svgoConfig: { plugins: ['preset-default'] }, template: ({ componentName, jsx }, { tpl }) => tpl\`const \${componentName} = () => \${jsx};\` } } } };
void svgr;
// @ts-expect-error The watcher wrapper does not expose ref.
watcher.ref();
// @ts-expect-error Prompt answers retain their declared field types.
answer.then(value => { const invalid: number = value.name; });
// @ts-expect-error Paths must be strings.
upath.win32.normalize(42);
// @ts-expect-error Unsupported Sass API.
defineConfig({ tools: { sass: { api: 'invalid' } } });
// @ts-expect-error Unsupported SVG export.
defineConfig({ output: { svgDefaultExport: 'invalid' } });
// @ts-expect-error Parallelism is boolean or numeric.
defineConfig({ tools: { minifyCss: { parallel: 'invalid' } } });
// @ts-expect-error Compression thresholds must be numeric.
const invalidCompression: AppUserConfig = { output: { precompress: { gzip: { threshold: 'invalid' } } } };
// @ts-expect-error SVGR only supports named or default exports.
const invalidSvgr: AppUserConfig = { tools: { svgr: { svgrOptions: { exportType: 'component' } } } };
`;
try {
  discover(join(root, 'packages'));
  mkdirSync(modules, { recursive: true });
  stage('@modern-js/utils');
  stage('@modern-js/app-tools');
  stage('@modern-js/ultramodern-app-tools');
  link(
    '@types/node',
    realpathSync(join(root, 'packages/toolkit/utils/node_modules/@types/node')),
  );
  const utils = join(modules, '@modern-js/utils/dist/compiled');
  // No compiler aliases, ambient shims, consumer React types, or Webpack install.
  cpSync(join(root, 'packages/toolkit/utils/dist/compiled'), utils, {
    recursive: true,
  });
  const file = join(temp, 'consumer.ts');
  writeFileSync(file, source);
  const built = compile(file);
  assert.equal(built.status, 0, built.output);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
