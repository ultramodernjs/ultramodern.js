// Both npm and pnpm consumers must type-check next to Babel 8 without
// loading external SVGR, Babel, SVGO or Prettier declarations.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import tsgoInvocation from '../lib/tsgo-invocation.js';
import { emitSvgrDeclarations } from '../prebundle/ultramodern/public-declarations.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const producer = join(root, 'packages/solutions/app-tools-extensions');
/**
 * @param {string} file
 * @returns {{version: string, dependencies: Record<string, string>, peerDependencies: Record<string, string>, devDependencies: Record<string, string>}}
 */
const manifest = file => JSON.parse(readFileSync(file, 'utf8'));
const extensions = manifest(join(producer, 'package.json'));
const windows = process.platform === 'win32';

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 */
function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
    shell: windows,
  });
  if (result.error !== undefined) throw result.error;
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`,
  );
}

/**
 * @param {string} consumer
 * @param {string} file
 */
function compile(consumer, file) {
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
      '--listFiles',
      file,
    ],
  });
  const result = spawnSync(invocation.command, invocation.argv, {
    cwd: consumer,
    encoding: 'utf8',
    timeout: 120_000,
    shell: invocation.shell,
  });
  if (result.error !== undefined) throw result.error;
  const lines = `${result.stdout}${result.stderr}`.split(/\r?\n/);
  return {
    status: result.status,
    output: lines.join('\n'),
    files: lines
      .filter(
        line => /\.d\.[cm]?ts$|\.ts$/.test(line) && !/error TS/.test(line),
      )
      .map(line => line.replaceAll('\\', '/')),
  };
}

// The installed package that owns a loaded declaration file.
/**
 * @param {string} file
 */
function owner(file) {
  const path = file.slice(file.lastIndexOf('/node_modules/') + 14);
  const parts = path.split('/');
  const [scope, name] = parts;
  assert.ok(scope);
  if (!scope.startsWith('@')) return scope;
  assert.ok(name);
  return `${scope}/${name}`;
}

const source = `import type { PluginSvgrOptions } from '@modern-js/app-tools-extensions/svgr';
type SvgrOptions = NonNullable<PluginSvgrOptions['svgrOptions']>;
type Template = NonNullable<SvgrOptions['template']>;
type Tpl = Parameters<Template>[1]['tpl'];
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
export const tplBuildsTemplateStatements: Equal<ReturnType<Tpl>, ReturnType<Template>> = true;
export const template: Template = ({ componentName, jsx }, { tpl }) =>
  tpl\`const \${componentName} = () => \${jsx};\`;
export const options: PluginSvgrOptions = {
  mixedImport: true,
  parallel: true,
  exclude: /icons/,
  svgrOptions: {
    exportType: 'default',
    icon: 24,
    template,
    prettierConfig: { semi: false },
    jsx: { babelConfig: { plugins: [] } },
    svgoConfig: { plugins: ['preset-default', { name: 'prefixIds', params: { prefix: 'icon' } }] },
  },
};
// @ts-expect-error SVGR exports are 'named' or 'default'.
export const invalidExport: PluginSvgrOptions = { svgrOptions: { exportType: 'component' } };
// @ts-expect-error SVGO custom plugins need fn.
export const invalidSvgo: PluginSvgrOptions = { svgrOptions: { svgoConfig: { plugins: [{ name: 'custom' }] } } };
declare const tpl: Tpl;
// @ts-expect-error tpl builds Babel statements.
export const invalidTemplate: number = tpl\`x\`;
`;

test('packed app-tools-extensions publishes self-contained SVGR option declarations', () => {
  const { OWNED_TEMP_DIR } = process.env;
  const temp = mkdtempSync(join(OWNED_TEMP_DIR ?? tmpdir(), 'packed-svgr-'));
  try {
    const tarballs = join(temp, 'tarballs');
    mkdirSync(tarballs);
    run('pnpm', ['pack', '--pack-destination', tarballs], producer);
    const [archive] = readdirSync(tarballs);
    assert.ok(archive);
    const tarball = join(tarballs, archive);
    // Unreleased workspace packages are not in the SVGR declaration graph;
    // the listed files below prove no stub is loaded.
    /** @type {Record<string, string>} */
    const overrides = {};
    for (const [name, range] of Object.entries({
      ...extensions.dependencies,
      ...extensions.peerDependencies,
    })) {
      if (!range.startsWith('workspace:')) continue;
      const stub = join(temp, 'stubs', name);
      mkdirSync(stub, { recursive: true });
      writeFileSync(
        join(stub, 'package.json'),
        JSON.stringify({ name, version: extensions.version }),
      );
      overrides[name] = `file:${stub}`;
    }
    const consumerManifest = {
      private: true,
      dependencies: {
        '@modern-js/app-tools-extensions': `file:${tarball}`,
        '@rsbuild/core': extensions.peerDependencies['@rsbuild/core'],
        '@rsbuild/plugin-svgr':
          extensions.devDependencies['@rsbuild/plugin-svgr'],
      },
      devDependencies: {
        '@babel/core': manifest(join(root, 'package.json')).devDependencies[
          '@babel/core'
        ],
        '@types/node': extensions.devDependencies['@types/node'],
      },
    };
    for (const manager of ['pnpm', 'npm']) {
      const consumer = join(temp, manager);
      mkdirSync(consumer);
      if (manager === 'pnpm') {
        writeFileSync(
          join(consumer, 'package.json'),
          JSON.stringify(consumerManifest),
        );
        writeFileSync(
          join(consumer, 'pnpm-workspace.yaml'),
          `packages: [.]\nautoInstallPeers: false\nstrictPeerDependencies: false\noverrides: ${JSON.stringify(overrides)}\n`,
        );
        run(
          'pnpm',
          ['install', '--ignore-scripts', '--prefer-offline'],
          consumer,
        );
      } else {
        writeFileSync(
          join(consumer, 'package.json'),
          JSON.stringify({ ...consumerManifest, overrides }),
        );
        run(
          'npm',
          [
            'install',
            '--ignore-scripts',
            '--legacy-peer-deps',
            '--no-audit',
            '--no-fund',
          ],
          consumer,
        );
      }
      writeFileSync(join(consumer, 'consumer.ts'), source);
      const published = compile(consumer, 'consumer.ts');
      assert.equal(published.status, 0, `${manager}: ${published.output}`);
      const owners = new Set(
        published.files
          .filter(file => file.includes('/node_modules/'))
          .map(owner),
      );
      for (const name of owners)
        assert.doesNotMatch(
          name,
          /^(@svgr\/|@rsbuild\/plugin-svgr$|svgo$|prettier$|@babel\/|@types\/babel__|@modern-js\/(?!app-tools-extensions$))/,
          `${manager}: loaded ${name}`,
        );
    }

    // The SVGR graph of a fresh, unpatched install yields declarations that
    // pass the same consumer; Babel 7 and Prettier types are build inputs.
    const consumer = join(temp, 'pnpm');
    const installed = realpathSync(
      join(consumer, 'node_modules/@modern-js/app-tools-extensions/dist/types'),
    );
    const svgr = join(installed, 'svgr.d.ts');
    writeFileSync(svgr, readFileSync(join(producer, 'src/svgr.ts'), 'utf8'));
    emitSvgrDeclarations(
      installed,
      /** @param {string} name */ name =>
        realpathSync(
          join(
            name === '@rsbuild/plugin-svgr' ? consumer : producer,
            'node_modules',
            name,
          ),
        ),
    );
    const fresh = compile(consumer, 'consumer.ts');
    assert.equal(fresh.status, 0, fresh.output);
    console.log('fresh unpatched SVGR producer: strict library check passed');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
