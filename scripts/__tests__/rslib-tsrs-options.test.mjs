import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const defaultCompilerOptions = {
  tsgo: true,
  typescriptPath: fileURLToPath(
    new URL('../tsrs-dts/version.cjs', import.meta.url),
  ),
};
const configUrls = [
  '../../packages/cli/adapter-rstest/rslib.config.mts',
  '../../packages/runtime/plugin-image/rslib.config.mts',
  '../../packages/runtime/renderer-solid/rslib.config.mts',
].map(relativePath => new URL(relativePath, import.meta.url).href);
const compilerModule = '/not-installed/compiler with spaces/version.cjs';

/**
 * @typedef {{ dts?: unknown, source?: { entry: { runtime?: string } }, output?: { target: string } }} SerializedLib
 * @param {string} source
 * @param {string | undefined} compiler
 * @returns {{ lib: SerializedLib[] }[]}
 */
function importInChild(source, compiler) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' };
  delete env['ULTRAMODERN_DTS_COMPILER_MODULE'];
  if (compiler !== undefined) {
    env['ULTRAMODERN_DTS_COMPILER_MODULE'] = compiler;
  }
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { env, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

for (const [name, compiler] of [
  ['unset', undefined],
  ['empty', ''],
  ['configured', compilerModule],
]) {
  test(`actual Rslib configs preserve declaration settings with ${name} compiler`, {
    skip: Number(process.versions.node.split('.')[0]) < 26,
  }, () => {
    const configs = importInChild(
      `const configs = await Promise.all(
           ${JSON.stringify(configUrls)}.map(async url => (await import(url)).default),
         );
         console.log(JSON.stringify(configs));`,
      compiler,
    );
    const options =
      compiler !== undefined && compiler !== ''
        ? { tsgo: true, typescriptPath: compiler }
        : defaultCompilerOptions;
    const [adapter, image, solid] = configs;
    assert.ok(adapter?.lib[0]);
    assert.ok(image);
    assert.ok(solid);
    assert.deepEqual(adapter.lib[0].dts, options);
    const runtime = image.lib.find(
      lib => lib.source?.entry.runtime !== undefined,
    );
    assert.ok(runtime);
    assert.deepEqual(runtime.dts, options);
    const server = solid.lib.find(lib => lib.output?.target === 'node');
    const web = solid.lib.find(lib => lib.output?.target === 'web');
    assert.ok(server);
    assert.ok(web);
    assert.deepEqual(server.dts, {
      abortOnError: true,
      bundle: false,
      distPath: './dist/types',
      ...options,
    });
    assert.equal(web.dts, false);
  });
}
