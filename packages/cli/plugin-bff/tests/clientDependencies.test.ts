import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fs } from '@modern-js/utils';

const root = path.resolve(__dirname, '../../../..');
const GET = 'export const get = async () => ({});\n';
const POST = 'export const post = async () => ({});\n';

// Real processes: a warm build starts without Node's module cache, while watch
// keeps it and relies on the dev server's native module cache.
const script = `
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [app, repository, mode] = process.argv.slice(1);
const plugin = createRequire(path.join(repository, 'packages/cli/plugin-bff/package.json'));
const load = file => import(pathToFileURL(file).href);
const { rspack } = await load(plugin.resolve('@rsbuild/core'));
const { registerPathsLoader } = await load(
  path.join(repository, 'packages/solutions/app-tools/src/esm/register-esm.mjs'),
);
await registerPathsLoader({ appDir: app, baseUrl: app, paths: {} });
const compiler = rspack({
  context: app,
  mode: 'development',
  devtool: false,
  target: 'node',
  entry: './src/index.js',
  output: { path: path.join(app, 'dist'), library: { type: 'commonjs2' } },
  cache: {
    type: 'persistent',
    storage: { type: 'filesystem', directory: path.join(app, '.cache') },
  },
  experiments: { nativeWatcher: true },
  module: {
    rules: [{
      test: file => file.startsWith(path.join(app, 'api')),
      loader: path.join(repository, 'packages/cli/plugin-bff/dist/cjs/loader.js'),
      options: {
        appDir: app,
        apiDir: path.join(app, 'api'),
        lambdaDir: path.join(app, 'api/lambda'),
        existLambda: true,
        prefix: '/api',
        port: 8080,
        target: 'client',
        requestCreator: path.join(app, 'request.js'),
        clientCodegenPlugin: './codegen.cjs',
      },
    }],
  },
});
const result = stats => {
  if (stats.hasErrors()) throw new Error(stats.toString());
  const bundle = path.join(app, 'dist/main.js');
  const require = createRequire(bundle);
  delete require.cache[bundle];
  const runs = path.join(app, 'runs.log');
  const loaderRuns = fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').length : 0;
  fs.rmSync(runs, { force: true });
  return { ...require(bundle).clients, loaderRuns };
};
const results = [];
if (mode === 'build') {
  const stats = await new Promise((resolve, reject) =>
    compiler.run((error, value) => (error ? reject(error) : resolve(value))),
  );
  results.push(result(stats));
} else {
  let settle;
  const next = () => new Promise((resolve, reject) => {
    settle = (error, stats) => (error ? reject(error) : resolve(stats));
  });
  const edit = async (file, content) => {
    const done = next();
    const filename = path.join(app, file);
    // The dev server's watcher announces every API and shared change.
    fs.writeFileSync(filename, content);
    channel('modern-js:dev:invalidate').publish(filename);
    results.push(result(await done));
  };
  const first = next();
  let compilations = 0;
  compiler.watch({ aggregateTimeout: 50 }, (error, stats) => {
    compilations++;
    settle(error, stats);
  });
  result(await first);
  await edit('api/impl.ts', ${JSON.stringify(GET + POST)});
  await edit('shared/impl.ts', ${JSON.stringify(GET + POST)});
  await edit('src/client.js', 'export default 2;');
  const settled = compilations;
  await new Promise(resolve => setTimeout(resolve, 1000));
  results.push({ idleCompilations: compilations - settled });
}
await new Promise(resolve => compiler.close(resolve));
process.stdout.write('RESULT' + JSON.stringify(results));
`;

test('generated clients follow the API and shared files they re-export', async () => {
  const app = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'bff-client-deps-')),
  );
  const write = (file: string, content: string) =>
    fs.outputFile(path.join(app, file), content);
  const run = async (mode: 'build' | 'watch') => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', script, app, root, mode],
      { env: { ...process.env, NODE_ENV: 'development' } },
    );
    return JSON.parse(stdout.slice(stdout.lastIndexOf('RESULT') + 6));
  };
  try {
    await write('package.json', '{"name":"bff-client-deps"}');
    await write(
      'request.js',
      'export const createRequest = options => options;',
    );
    await write(
      'codegen.cjs',
      `exports.modifyClient = () => require('node:fs').appendFileSync(${JSON.stringify(path.join(app, 'runs.log'))}, '.');`,
    );
    await write('api/lambda/local.ts', "export * from '../impl.ts';");
    await write(
      'api/lambda/shared.ts',
      "export * from '../../shared/impl.ts';",
    );
    await write('api/impl.ts', GET);
    await write('shared/impl.ts', GET);
    await write('src/client.js', 'export default 0;');
    await write(
      'src/index.js',
      `import * as local from '../api/lambda/local.ts';
import * as shared from '../api/lambda/shared.ts';
import './client.js';
export const clients = { local: Object.keys(local), shared: Object.keys(shared) };`,
    );
    const both = ['get', 'post'];

    expect(await run('build')).toEqual([
      { local: ['get'], shared: ['get'], loaderRuns: 2 },
    ]);
    await write('src/client.js', 'export default 1;');
    expect(await run('build')).toEqual([
      { local: ['get'], shared: ['get'], loaderRuns: 0 },
    ]);
    await write('api/impl.ts', GET + POST);
    expect(await run('build')).toEqual([
      { local: both, shared: ['get'], loaderRuns: 2 },
    ]);
    await write('shared/impl.ts', GET + POST);
    expect(await run('build')).toEqual([
      { local: both, shared: both, loaderRuns: 2 },
    ]);

    await write('api/impl.ts', GET);
    await write('shared/impl.ts', GET);
    expect(await run('watch')).toEqual([
      { local: both, shared: ['get'], loaderRuns: 2 },
      { local: both, shared: both, loaderRuns: 2 },
      { local: both, shared: both, loaderRuns: 0 },
      { idleCompilations: 0 },
    ]);
  } finally {
    await fs.remove(app);
  }
}, 60_000);
