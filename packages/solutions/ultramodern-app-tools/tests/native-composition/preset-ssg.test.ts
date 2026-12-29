import os from 'node:os';
import vm from 'node:vm';
import { type AppTools, appTools } from '@modern-js/app-tools';
import { createCloudflareBuilderPlugin } from '@modern-js/app-tools-extensions/cloudflare-builder';
import { resolveDeployTarget } from '@modern-js/app-tools-extensions/config';
import { createConfigOptions } from '@modern-js/plugin/cli';
import { fs, isSSGEntry, isSSR, upath } from '@modern-js/utils';
import { createRsbuild, type RspackChain, rspack } from '@rsbuild/core';
import { afterEach, beforeEach, expect, it, rstest } from '@rstest/core';
import { ssgPlugin } from '../../../../cli/plugin-ssg/src';
import { readJSONSpec } from '../../../../cli/plugin-ssg/src/libs/util';
import { getBuilderEnvironments } from '../../../app-tools/src/builder/generator/getBuilderEnvironments';
import { getServerRoutes } from '../../../app-tools/src/plugins/analyze/getServerRoutes';
import { generateRoutes } from '../../../app-tools/src/utils/routes';
import { presetUltramodern } from '../../src/native-composition/preset';
import type { AppUserConfig } from '../../src/native-composition/types';
import { presetUltramodernWorkspace } from '../../src/native-composition/workspace-preset';

// Use the checked-out normalization code, even when @modern-js/utils has
// not yet been rebuilt (it does not export a modern:source condition).
rstest.mock('@modern-js/utils', () => ({
  ...rstest.requireActual('@modern-js/utils'),
  ...rstest.requireActual('../../../../toolkit/utils/src/cli/is/config'),
}));
rstest.mock('../../../../cli/plugin-ssg/src/server', () => ({
  createServer: (_context: unknown, routes: { urlPath: string }[]) =>
    Promise.resolve(routes.map(route => `<h1>${route.urlPath}</h1>`)),
}));

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

let root: string;
let cwd: string;
beforeEach(() => {
  rstest.stubEnv('NODE_ENV', 'production');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'um-ssg-preset-'));
  cwd = path.join(root, 'verticals/website');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ name: 'website', version: '1.0.0' }),
  );
});
afterEach(() => {
  rstest.unstubAllEnvs();
  fs.rmSync(root, { force: true, recursive: true });
});

function workspace(
  config: AppUserConfig,
  deployTarget: 'node' | 'cloudflare' = 'cloudflare',
  environment: Record<string, string> = {},
) {
  const topology = path.join(root, 'topology');
  fs.mkdirSync(path.join(topology, 'local-overlays'), { recursive: true });
  fs.writeFileSync(
    path.join(topology, 'reference-topology.json'),
    JSON.stringify({
      schemaVersion: 1,
      shell: { id: 'shell', kind: 'shell', path: 'apps/shell' },
      verticals: [
        {
          id: 'website',
          kind: 'vertical',
          renderer: 'react',
          surfaceProfile: 'ui-only',
          path: 'verticals/website',
          package: 'website',
          moduleFederation: {
            name: 'website',
            exposes: ['./Route', './Widget'],
            remotes: [],
          },
          deliveryUnit: {
            unitId: 'site/website',
            buildMarker: '0123456789abcdef',
            packageName: 'website',
            version: '1.0.0',
          },
          cloudflare: {
            workerName: 'website',
            publicUrlEnv: 'ULTRAMODERN_PUBLIC_URL_WEBSITE',
            compatibilityDate: '2026-06-02',
          },
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(topology, 'local-overlays/development.json'),
    JSON.stringify({ schemaVersion: 1, ports: { shell: 3020, website: 3030 } }),
  );
  return presetUltramodernWorkspace(config, {
    appId: 'website',
    from: path.join(cwd, 'modern.config.ts'),
    deployTarget,
    environment,
  });
}

function analyze(preset: AppUserConfig, names = ['index']) {
  return createConfigOptions<AppTools>({
    command: 'build',
    configFile: false,
    cwd,
    internalPlugins: [
      appTools({ rendererExtensions: false, serverExtensions: false }),
      createCloudflareBuilderPlugin(),
    ],
    config: {
      ...preset,
      plugins: [...(preset.plugins ?? []), ssgPlugin()],
    },
  }).then(({ config, getAppContext }) => {
    const api = getAppContext()._internalContext.pluginAPI!;
    const hooks = api.getHooks();
    api.updateAppContext({
      deployTarget: resolveDeployTarget({
        argv: [],
        configTarget: config.deploy?.target,
      }),
    });
    return hooks.modifyEntrypoints
      .call({
        entrypoints: names.map(entryName => ({
          entryName,
          entry: path.join(cwd, entryName, 'index.jsx'),
          isMainEntry: entryName === config.source.mainEntryName,
        })),
      })
      .then(({ entrypoints }) =>
        hooks.modifyServerRoutes
          .call({
            routes: getServerRoutes(entrypoints, {
              config,
              appContext: getAppContext(),
            }),
          })
          .then(({ routes }) => ({ routes, entrypoints })),
      )
      .then(({ routes, entrypoints }) => {
        api.updateAppContext({
          entrypoints,
          checkedEntries: names,
          serverRoutes: routes,
        });
        const context = getAppContext();
        const render = () =>
          hooks.onAfterBuild
            .call({} as Parameters<typeof hooks.onAfterBuild.call>[0])
            .then(() => readJSONSpec(context.distDirectory));
        return generateRoutes(context)
          .then(() =>
            hooks.modifyBuilderEnvironments.call({
              environments: getBuilderEnvironments(config, context, config)
                .environments,
            }),
          )
          .then(({ environments }) => ({
            config,
            routes,
            environments,
            render,
          }));
      });
  });
}

it.each(['plain', 'node', 'cloudflare'] as const)(
  'prerenders %s without request SSR or a Worker compiler',
  target => {
    const config =
      target === 'plain'
        ? presetUltramodern({ output: { ssg: true } }, { environment: {} })
        : workspace({ output: { ssg: true } }, target);
    expect(config.server?.ssr).toBeUndefined();
    expect(config.output?.assetPrefix).toBe('/');
    if (target === 'cloudflare') expect(config.deploy?.worker?.ssr).toBe(false);
    return analyze(config).then(({ routes, environments, render }) => {
      expect(routes).toMatchObject([{ isSSR: false, urlPath: '/' }]);
      expect(Object.keys(environments)).toEqual(['client', 'server']);
      expect(environments['server']?.output?.target).toBe('node');
      return render().then(({ routes: published }) => {
        expect(published).toMatchObject([
          { isSSG: true, isSSR: false, urlPath: '/' },
        ]);
      });
    });
  },
);

it('compiles only the Node prerenderer for an explicit assets-only site', () => {
  const config = workspace({
    output: { ssg: true },
    deploy: { worker: { mode: 'assets-only' } },
  });
  expect(config.deploy?.worker).toMatchObject({
    mode: 'assets-only',
    ssr: false,
  });
  return analyze(config).then(({ environments, render }) => {
    expect(Object.keys(environments)).toEqual(['client', 'server']);
    return render().then(({ routes: published }) => {
      expect(published).toMatchObject([{ isSSG: true, isSSR: false }]);
    });
  });
});

it.each([
  ['global', { server: { ssr: true } }, {}],
  ['entry', { server: { ssrByEntries: { index: true } } }, {}],
  ['federation', {}, { enableModuleFederationSSR: true }],
] as const)(
  'leaves explicit %s conflicts to plugin-ssg',
  (_, config, options) =>
    analyze(
      presetUltramodern(
        {
          ...config,
          source: { mainEntryName: 'index' },
          output: { ssg: true },
        },
        options,
      ),
    ).then(({ render }) =>
      expect(render()).rejects.toThrow(
        'SSG and SSR cannot share / in entry index',
      ),
    ),
);

it('resolves mixed entries once, retaining live Worker SSR and the static Node compiler', () => {
  const select = rstest.fn((entry: string) => entry === 'index');
  return analyze(workspace({ output: { ssg: select } }), [
    'index',
    'live',
  ]).then(({ config, routes, environments, render }) => {
    expect(isSSGEntry(config, 'index')).toBe(true);
    expect(isSSGEntry(config, 'live')).toBe(false);
    expect(config.server.ssrByEntries).toEqual({ index: false });
    expect(config.deploy.worker?.ssr).toBe(true);
    expect(routes).toMatchObject([
      { entryName: 'index', isSSR: false },
      { entryName: 'live', isSSR: true, worker: 'worker/live.js' },
    ]);
    expect(environments['server']?.source?.entry).toHaveProperty('index');
    expect(environments['workerSSR']?.output?.module).toBe(true);
    expect(environments['workerSSR']?.source?.entry).toHaveProperty('live');
    expect(environments['workerSSR']?.source?.entry).not.toHaveProperty(
      'index',
    );
    return render().then(({ routes: published }) => {
      expect(published).toMatchObject([
        { entryName: 'index', isSSG: true },
        { entryName: 'live', isSSR: true },
      ]);
      expect(select.mock.calls).toEqual([
        ['index', { baseUrl: '/' }],
        ['live', { baseUrl: '/' }],
      ]);
    });
  });
});

it.each([false, true])(
  'preserves explicit Worker SSR %s for a generated static site',
  ssr =>
    analyze(
      workspace({ output: { ssg: true }, deploy: { worker: { ssr } } }),
    ).then(({ config, environments, render }) => {
      expect(config.deploy.worker?.ssr).toBe(ssr);
      expect(Boolean(environments['workerSSR'])).toBe(ssr);
      expect(environments['server']?.output?.target).toBe('node');
      return render().then(({ routes: published }) => {
        expect(published).toMatchObject([{ isSSG: true, isSSR: false }]);
      });
    }),
);

it('retains the explicitly requested Worker compiler after resolving a static factory', () =>
  analyze(
    workspace({
      output: { ssg: () => true },
      deploy: { worker: { ssr: true } },
    }),
  ).then(({ config, environments, render }) => {
    expect(isSSR(config)).toBe(false);
    expect(config.deploy.worker?.ssr).toBe(true);
    expect(environments['workerSSR']?.source?.entry).toHaveProperty('index');
    return render().then(({ routes: published }) => {
      expect(published).toMatchObject([{ isSSG: true, isSSR: false }]);
    });
  }));

it('retains the build-time compiler for all entries of a global SSG object', () =>
  analyze(
    workspace({
      html: { outputStructure: 'nested' },
      output: { ssg: { routes: ['/'] } },
    }),
    ['index', 'blog'],
  ).then(({ config, environments, render }) => {
    expect(isSSR(config)).toBe(false);
    expect(config.deploy.worker?.ssr).toBe(false);
    expect(environments['workerSSR']).toBeUndefined();
    for (const name of ['index', 'blog']) {
      expect(config.output.ssgByEntries?.[name]).toEqual({ routes: ['/'] });
      expect(environments['server']?.source?.entry).toHaveProperty(name);
    }
    return render().then(({ routes: published }) => {
      expect(published).toMatchObject([
        { entryName: 'index', isSSG: true },
        { entryName: 'blog', isSSG: true },
      ]);
    });
  }));

it('honors an explicit federation opt-out in a mixed plain preset', () =>
  analyze(
    presetUltramodern(
      { output: { ssgByEntries: { index: true } } },
      { enableModuleFederationSSR: false },
    ),
    ['index', 'live'],
  ).then(({ config, routes }) => {
    expect(isSSR(config)).toBe(false);
    expect(routes.every(route => route.isSSR !== true)).toBe(true);
  }));

it('does not mask an explicit main-entry alias conflict when resolving a factory', () =>
  analyze(
    workspace({
      server: { ssrByEntries: { website: true } },
      output: { ssgByEntries: { index: () => true } },
    }),
  ).then(({ render }) =>
    expect(render()).rejects.toThrow(
      'SSG and SSR cannot share / in entry index',
    ),
  ));

it('gives a nonempty per-entry map precedence over global SSG and preserves explicit SSR settings', () =>
  analyze(
    workspace({
      server: { ssrByEntries: { admin: { mode: 'string' } } },
      output: {
        ssg: true,
        ssgByEntries: { index: { routes: ['/'] }, live: false },
      },
      deploy: { worker: { ssr: false } },
    }),
    ['index', 'admin', 'live'],
  ).then(({ config, render }) => {
    expect(config.deploy.worker?.ssr).toBe(false);
    expect(config.server.ssrByEntries).toEqual({
      index: false,
      admin: { mode: 'string' },
    });
    return render().then(({ routes: published }) => {
      expect(published).toMatchObject([
        { entryName: 'index', isSSG: true },
        { entryName: 'admin', isSSR: true, isStream: false },
        { entryName: 'live', isSSR: true, isStream: true },
      ]);
    });
  }));

it('selects the most specific normalized mount, not the last matching prefix', () => {
  const select = rstest.fn(
    (_name: string, { baseUrl }: { baseUrl?: string | string[] }) =>
      baseUrl === '/en/'
        ? { routes: [{ url: '/', output: 'en/index.html' }] }
        : false,
  );
  return analyze(
    workspace({
      server: { baseUrl: ['/en/', '/english', '/'] },
      output: { ssgByEntries: { index: select } },
    }),
  ).then(({ render }) =>
    render().then(({ routes }) => {
      expect(routes).toMatchObject([
        { urlPath: '/en', isSSG: true, isSSR: false },
        { urlPath: '/english', isSSR: true },
        { urlPath: '/', isSSR: true },
      ]);
      expect(select.mock.calls).toEqual([
        ['index', { baseUrl: '/en/' }],
        ['index', { baseUrl: '/english' }],
        ['index', { baseUrl: '/' }],
      ]);
    }),
  );
});

it('does not turn a false factory into static output or apply static prefix checks', () => {
  const select = rstest.fn(() => false);
  return analyze(
    workspace({ output: { ssg: select, assetPrefix: 'auto' } }),
  ).then(({ config, render }) => {
    expect(isSSR(config)).toBe(true);
    expect(config.deploy.worker?.ssr).toBe(true);
    expect(config.output.assetPrefix).toBe('auto');
    return render().then(({ ssg }) => {
      expect(ssg).toBeUndefined();
      expect(select).toHaveBeenCalledTimes(1);
    });
  });
});

it.each([false, true])(
  'shares the Node configuration only for a selected factory (%s)',
  selected =>
    analyze(workspace({ output: { ssg: () => selected } }, 'node')).then(
      ({ config }) => {
        expect(config.performance?.parallelBuild).toBe(!selected);
        expect(config.output.assetPrefix).toBe(
          selected ? '/' : 'http://localhost:3030/',
        );
      },
    ),
);

it('uses the last merged SSG value and ignores empty or disabled configurations', () => {
  for (const ssg of [undefined, false, [true, false]]) {
    const config = workspace({ output: { ssg } } as AppUserConfig);
    expect(config.server?.ssr).toMatchObject({ moduleFederationAppSSR: true });
    expect(config.deploy?.worker?.ssr).toBe(true);
    expect(config.output?.assetPrefix).toBe('auto');
  }
  const enabled = workspace({
    output: { ssg: [false, true] },
  } as AppUserConfig);
  expect(enabled.server?.ssr).toBeUndefined();
  expect(enabled.output?.ssg).toBe(true);
  const disabled = workspace({
    output: { ssg: true, ssgByEntries: { index: false } },
  });
  expect(isSSR(disabled)).toBe(true);
  expect(disabled.output?.ssg).toBe(false);
  expect(disabled.output?.ssgByEntries).toBeUndefined();
  expect(disabled.output?.assetPrefix).toBe('auto');
});

it.each(['node', 'cloudflare'] as const)(
  'keeps %s dev URLs separate and honors asset prefix precedence',
  target => {
    const env = {
      MODERN_ASSET_PREFIX: 'https://cdn.example/release/',
      ULTRAMODERN_ASSET_PREFIX: '/assets/',
      ULTRAMODERN_PUBLIC_URL_WEBSITE: 'https://site.example/sub/',
    };
    const config = { output: { ssg: true } };
    expect(workspace(config, target).dev?.assetPrefix).toBe(
      target === 'node' ? 'http://localhost:3030/' : 'auto',
    );
    expect(workspace(config, target, env).output?.assetPrefix).toBe(
      env.MODERN_ASSET_PREFIX,
    );
    expect(
      workspace(config, target, { ...env, MODERN_ASSET_PREFIX: '' }).output
        ?.assetPrefix,
    ).toBe('/assets/');
    expect(
      workspace(config, target, {
        ULTRAMODERN_PUBLIC_URL_WEBSITE: env.ULTRAMODERN_PUBLIC_URL_WEBSITE,
      }).output?.assetPrefix,
    ).toBe('https://site.example/sub/');
    expect(
      workspace({ output: { ssg: true, assetPrefix: '/docs/' } }, target, env)
        .output?.assetPrefix,
    ).toBe('/docs/');
    expect(
      presetUltramodern(config, { environment: env }).output?.assetPrefix,
    ).toBe(env.MODERN_ASSET_PREFIX);
  },
);

it.each(['auto', '', './static/', '../', 'assets/', 'not-a-url'])(
  'rejects unsafe static prefix %j',
  assetPrefix => {
    expect(() =>
      presetUltramodern({ output: { ssg: true, assetPrefix } }),
    ).toThrow(/SSG requires output.assetPrefix/u);
  },
);

it('rejects a relative environment prefix only after a factory selects a page', () => {
  const preset = workspace({ output: { ssg: () => true } }, 'cloudflare', {
    MODERN_ASSET_PREFIX: './assets/',
  });
  return expect(analyze(preset)).rejects.toThrow(
    /SSG requires output.assetPrefix/u,
  );
});

it('roots nested HTML and CSS assets without loading exposed chunks from the shell', () => {
  const preset = workspace({ output: { ssg: true } });
  fs.writeFileSync(path.join(cwd, 'index.js'), 'import "./style.css";');
  fs.writeFileSync(
    path.join(cwd, 'widget.js'),
    'export default "website widget";',
  );
  fs.writeFileSync(
    path.join(cwd, 'style.css'),
    '@font-face{font-family: Site;src: url(./site.woff2)}',
  );
  const font = Buffer.alloc(5120, 42);
  fs.writeFileSync(path.join(cwd, 'site.woff2'), font);
  const bundlerChain = preset.tools?.bundlerChain;
  const assetPrefix = preset.output?.assetPrefix;
  if (bundlerChain === undefined || assetPrefix === undefined)
    throw new Error('Missing preset asset policy');
  return createRsbuild({
    cwd,
    config: {
      mode: 'production',
      environments: { client: { source: { entry: { index: './index.js' } } } },
      tools: { bundlerChain },
      output: {
        assetPrefix,
        minify: false,
        sourceMap: false,
      },
      performance: { printFileSize: false },
      plugins: [
        {
          name: 'website-container',
          setup(api) {
            api.modifyBundlerChain((chain: RspackChain) => {
              chain
                .plugin('plugin-module-federation')
                .use(rspack.container.ModuleFederationPluginV1, [
                  {
                    name: 'website',
                    filename: 'remoteEntry.js',
                    exposes: { './Widget': './widget.js' },
                  },
                ]);
            });
          },
        },
      ],
    },
  })
    .then(rsbuild => rsbuild.build())
    .then(built => built.close())
    .then(() => {
      const nested = new URL('https://website.example/en/blog/hello/');
      const asset = (url: URL) =>
        fs.readFileSync(path.join(cwd, 'dist', url.pathname));
      const html = asset(new URL('/index.html', nested)).toString();
      const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/gu)];
      expect(scripts.length).toBeGreaterThan(0);
      for (const [, src] of scripts) {
        expect(asset(new URL(src!, nested)).length).toBeGreaterThan(0);
      }
      const stylesheet = new URL(
        html.match(/href="([^"]+\.css)"/u)![1]!,
        nested,
      );
      const fontPath = asset(stylesheet)
        .toString()
        .match(/url\(["']?([^"')]+\.woff2)/u)![1]!;
      expect(asset(new URL(fontPath, stylesheet))).toEqual(font);

      const remote = new URL('/remoteEntry.js', nested);
      const requests: URL[] = [];
      const context = vm.createContext({
        self: {},
        setTimeout,
        clearTimeout,
        document: {
          baseURI: 'https://shell.example/',
          currentScript: { tagName: 'SCRIPT', src: remote.href },
          getElementsByTagName: () => [],
          createElement: () => ({ setAttribute() {} }),
          head: {
            appendChild(script: {
              src: string;
              onload: (event: object) => void;
            }) {
              const url = new URL(script.src, 'https://shell.example/');
              requests.push(url);
              vm.runInContext(asset(url).toString(), context);
              script.onload({ type: 'load', target: script });
            },
          },
        },
      });
      vm.runInContext(asset(remote).toString(), context);
      const widget: Promise<() => { default: string }> =
        context['website'].get('./Widget');
      return widget.then(factory => {
        expect(factory().default).toBe('website widget');
        expect(requests.map(url => url.origin)).toEqual([remote.origin]);
      });
    });
});
