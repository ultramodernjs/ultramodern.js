import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SERVICE_WORKER_ENVIRONMENT_NAME } from '@modern-js/builder';
import { wait } from '@modern-js/utils/universal';
import {
  createRsbuild,
  type RsbuildConfig,
  type RsbuildPlugin,
  type Rspack,
} from '@rsbuild/core';
import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { builderPluginAdapterBasic } from '../../src/builder/shared/builderPlugins/adapterBasic';

const environmentNames = ['client', 'server', SERVICE_WORKER_ENVIRONMENT_NAME];

const environments: NonNullable<RsbuildConfig['environments']> = {
  client: { output: { target: 'web' } },
  server: { output: { target: 'node' } },
  [SERVICE_WORKER_ENVIRONMENT_NAME]: { output: { target: 'web-worker' } },
};

const adapter = (root: string) =>
  builderPluginAdapterBasic({
    appContext: {
      metaName: 'modern-js',
      internalDirectory: path.join(root, 'app/node_modules/.modern-js'),
    },
  });

// Module Federation appends its generated types to the ignored array this way.
const appendIgnored: RsbuildPlugin = {
  name: 'append-ignored',
  setup(api) {
    api.modifyBundlerChain(chain => {
      const watchOptions: Rspack.WatchOptions | undefined =
        chain.get('watchOptions');
      if (!Array.isArray(watchOptions?.ignored))
        throw new Error('Expected an ignored array');
      chain.watchOptions({
        ...watchOptions,
        ignored: watchOptions.ignored.concat('**/@mf-types/**'),
      });
    });
  },
};

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function watchApp(watchOptions: Rspack.WatchOptions = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'native-watcher-')),
  );
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name: string) => path.join(root, name);
  const write = (name: string, source: string) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), source);
  };
  write('app/package.json', '{"name":"app"}');
  write(
    'app/src/index.js',
    `import './value';
import 'linked';
import 'installed';
import './@mf-types/types';
import '../node_modules/.modern-js/main/generated';
const routes = require.context('./routes', true, /\\.js$/);
routes.keys().forEach(routes);`,
  );
  write('app/src/value.js', 'export default "value-0";');
  write('app/src/@mf-types/types.js', 'export default "types-0";');
  write('app/src/routes/page.js', 'export default "page-0";');
  write('app/node_modules/.modern-js/main/generated.js', '"generated-0";');
  write('app/node_modules/installed/index.js', '"installed-0";');
  write('linked/package.json', '{"name":"linked","main":"index.js"}');
  write('linked/index.js', '"linked-0";');
  fs.symlinkSync(file('linked'), file('app/node_modules/linked'), 'junction');

  const sources = new Map<string, string>();
  let compiles = 0;
  const observe: RsbuildPlugin = {
    name: 'observe',
    setup(api) {
      api.onAfterCreateCompiler(({ compiler }) => {
        const compilers =
          'compilers' in compiler ? compiler.compilers : [compiler];
        for (const { name = '', hooks } of compilers)
          hooks.done.tap('observe', stats => {
            compiles++;
            sources.set(
              name,
              stats.hasErrors()
                ? 'failed'
                : [...stats.compilation.modules]
                    .map(
                      module =>
                        `${module.identifier()}\n${module.originalSource()?.source() ?? ''}`,
                    )
                    .join('\n'),
            );
          });
      });
    },
  };
  const rsbuild = await createRsbuild({
    cwd: file('app'),
    rsbuildConfig: {
      logLevel: 'silent',
      source: { entry: { main: './src/index.js' } },
      dev: { lazyCompilation: false },
      environments,
      tools: { htmlPlugin: false, rspack: { watchOptions } },
      plugins: [adapter(root), appendIgnored, observe],
    },
  });
  const server = await rsbuild.createDevServer();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= server.close());
  cleanups.push(close);

  const everywhere = (matches: (source: string) => boolean) =>
    environmentNames.every(name => matches(sources.get(name) ?? 'failed'));
  const compiled = (matches: (source: string) => boolean) =>
    rs.waitUntil(() => everywhere(matches), { timeout: 15_000, interval: 10 });
  const contains = (text: string) => compiled(source => source.includes(text));
  await contains('value-0');
  return {
    file,
    write,
    close,
    compiled,
    contains,
    compiles: () => compiles,
    sources: () => [...sources.values()].join('\n'),
  };
}

describe('native watcher default', () => {
  const nativeWatcher = async (rsbuildConfig: RsbuildConfig) => {
    const rsbuild = await createRsbuild({
      rsbuildConfig: {
        source: { entry: { main: __filename } },
        environments,
        plugins: [adapter('/')],
        ...rsbuildConfig,
      },
    });
    const configs = await rsbuild.initConfigs();
    return configs.map(config => config.experiments?.nativeWatcher ?? false);
  };

  afterEach(() => {
    rs.unstubAllEnvs();
  });

  it('is on for every development environment only', async () => {
    expect(await nativeWatcher({ mode: 'development' })).toEqual([
      true,
      true,
      true,
    ]);
    expect(await nativeWatcher({ mode: 'production' })).toEqual([
      false,
      false,
      false,
    ]);
  });

  it.each<NonNullable<RsbuildConfig['tools']>>([
    { rspack: { experiments: { nativeWatcher: false } } },
    {
      bundlerChain: chain => {
        chain.experiments({ nativeWatcher: false });
      },
    },
  ])('lets the user turn it off with %o', async tools => {
    expect(await nativeWatcher({ mode: 'development', tools })).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('leaves Watchpack in charge when WATCHPACK_POLLING is set', async () => {
    rs.stubEnv('WATCHPACK_POLLING', '500');
    expect(await nativeWatcher({ mode: 'development' })).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe('native watcher in a running dev compiler', () => {
  it('rebuilds every environment for each kind of edit', async () => {
    const app = await watchApp();

    app.write('app/src/value.js', 'export default "value-1";');
    await app.contains('value-1');

    // Editors save atomically: write a sibling, then rename it into place.
    for (const value of ['value-2', 'value-3']) {
      app.write('app/src/value.js.tmp', `export default "${value}";`);
      fs.renameSync(
        app.file('app/src/value.js.tmp'),
        app.file('app/src/value.js'),
      );
      await app.contains(value);
    }

    fs.unlinkSync(app.file('app/src/value.js'));
    await app.compiled(source => source === 'failed');
    app.write('app/src/value.js', 'export default "value-4";');
    await app.contains('value-4');

    app.write('app/src/routes/user/profile/page.js', '"profile-0";');
    await app.contains('profile-0');
    app.write('app/src/routes/user/profile/page.js', '"profile-1";');
    await app.contains('profile-1');
    // Windows cannot rename a directory whose subdirectories are watched, with
    // this watcher or Watchpack, so rename the innermost one.
    fs.renameSync(
      app.file('app/src/routes/user/profile'),
      app.file('app/src/routes/user/profile-moved'),
    );
    await app.contains('user/profile-moved/page.js');
    app.write('app/src/routes/user/profile-moved/page.js', '"profile-2";');
    await app.contains('profile-2');
    fs.rmSync(app.file('app/src/routes/user'), { recursive: true });
    await app.compiled(
      source => source !== 'failed' && !source.includes('profile'),
    );
  });

  it('watches linked packages and generated files, but no ignored path', async () => {
    const app = await watchApp();

    app.write('linked/index.js', '"linked-1";');
    await app.contains('linked-1');
    app.write('app/node_modules/.modern-js/main/generated.js', '"generated-1"');
    await app.contains('generated-1');

    await wait(500);
    const compiles = app.compiles();
    app.write('app/node_modules/installed/index.js', '"installed-1";');
    app.write('app/src/@mf-types/types.js', 'export default "types-1";');
    await wait(1000);
    expect(app.compiles()).toBe(compiles);
  });

  it('uses the configured polling interval', async () => {
    const polled = await watchApp({ poll: 100 });
    polled.write('app/src/value.js', 'export default "polled";');
    await polled.contains('polled');
    polled.write('linked/index.js', '"linked-polled";');
    await polled.contains('linked-polled');

    // File system events would report this edit long before the next poll.
    const slow = await watchApp({ poll: 60_000 });
    // An edit made before the watcher starts is reported without a poll.
    await wait(500);
    slow.write('app/src/value.js', 'export default "unseen";');
    await wait(1000);
    expect(slow.sources()).not.toContain('unseen');
  });

  it('stops rebuilding once the dev server closes', async () => {
    const app = await watchApp();
    await app.close();
    const compiles = app.compiles();
    app.write('app/src/value.js', 'export default "late";');
    await wait(500);
    expect(app.compiles()).toBe(compiles);
  });
});
