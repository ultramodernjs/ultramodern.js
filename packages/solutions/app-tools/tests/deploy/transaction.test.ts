import { createHash } from 'node:crypto';
import os from 'node:os';
import {
  createDeployOutputAliasesPlugin,
  createDeployOutputPublicAssetsPlugin,
} from '@modern-js/app-tools-extensions/deploy-output/plugin';
import {
  type DeployOutput,
  getDeployStagingDirectory,
} from '@modern-js/app-tools-extensions/deploy-output/target';
import { createUltramodernReleaseEnvelopePlugin } from '@modern-js/app-tools-extensions/release-envelope/plugin';
import {
  type CLIPluginAPI,
  createAsyncHook,
  createPluginManager,
} from '@modern-js/plugin';
import { execaSync, fs, logger, upath } from '@modern-js/utils';
import { deploy } from '../../src/commands/deploy';
import deployPlugin from '../../src/plugins/deploy';
import * as deployUtils from '../../src/plugins/deploy/utils' with {
  rstest: 'importActual',
};
import type { AppTools } from '../../src/types';

// Trace a tiny app-local server package with real ndepe instead of tracing
// the framework checkout. Its listen method never opens a socket.
const resolveESMDependency = rstest.hoisted(() => rstest.fn());
rstest.mock('../../src/plugins/deploy/utils', () => ({
  ...deployUtils,
  resolveESMDependency,
}));

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

type Target = DeployOutput['target'];
const targets: Target[] = ['node', 'cloudflare', 'ghPages'];
const routes = [
  {
    entryName: 'main',
    entryPath: 'html/main/index.html',
    urlPath: '/',
    isSSG: true,
    isSSR: false,
  },
  {
    entryName: 'main',
    entryPath: 'html/main/en/blog/hello/index.html',
    urlPath: '/en/blog/hello',
    isSSG: true,
    isSSR: false,
  },
];

const digest = (directory: string) => {
  const hash = createHash('sha256');
  const entries = fs.readdirSync(directory, {
    recursive: true,
    encoding: 'utf8',
  });
  for (const name of entries.sort()) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    hash.update(name);
    if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
    if (stat.isFile()) hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
};

let appDirectory: string;
let output: string;
const write = (name: string, value: string) => {
  const file = path.join(appDirectory, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
};

beforeEach(() => {
  appDirectory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'modern-targets-')),
  );
  output = path.join(appDirectory, '.output');
  write('dist/route.json', JSON.stringify({ routes }));
  write('dist/html/main/index.html', '<h1>static page</h1>');
  write('dist/html/main/en/blog/hello/index.html', '<h1>Hello</h1>');
  write('assets/robots.txt', 'declared');
  write(
    'package.json',
    JSON.stringify({
      name: 'deploy-test',
      type: 'module',
      dependencies: { 'app-runtime': 'npm:fixture-runtime@1.0.0' },
    }),
  );
  write(
    'node_modules/fixture-runtime/package.json',
    '{"name":"fixture-runtime","version":"1.0.0","main":"index.js"}',
  );
  write('node_modules/fixture-runtime/index.js', 'module.exports = "booted"');
  fs.symlinkSync(
    'fixture-runtime',
    path.join(appDirectory, 'node_modules/app-runtime'),
    'dir',
  );
  const server = 'node_modules/@modern-js/prod-server';
  write(
    `${server}/package.json`,
    '{"name":"@modern-js/prod-server","version":"1.0.0","main":"index.js"}',
  );
  write(
    `${server}/index.js`,
    `exports.createProdServer = ({ routes }) => ({
      listen() { process.stdout.write(require("app-runtime") + routes[0].urlPath); }
    });`,
  );
  resolveESMDependency.mockResolvedValue(
    path.join(appDirectory, server, 'index.js'),
  );
  rstest.spyOn(logger, 'log').mockImplementation(() => {});
});

afterEach(() => {
  fs.rmSync(appDirectory, { recursive: true, force: true });
});

const command = (target: Target, missingArtifact = false) => {
  const context = {
    appDirectory,
    distDirectory: path.join(appDirectory, 'dist'),
    apiDirectory: path.join(appDirectory, 'api'),
    lambdaDirectory: path.join(appDirectory, 'api/lambda'),
    sharedDirectory: path.join(appDirectory, 'shared'),
    apiOnly: false,
    metaName: 'modern-js',
    moduleType: 'module',
    serverRoutes: routes,
    deployTarget: { target, explicit: true },
    deployOutput: undefined as DeployOutput | undefined,
  };
  const hooks = {
    _internalServerPlugins: createAsyncHook(),
    onBeforeDeploy: createAsyncHook<() => Promise<void>>(),
    deploy: createAsyncHook<() => Promise<void>>(),
    onAfterDeploy: createAsyncHook<() => Promise<void>>(),
  };
  const publicAssets = [{ from: 'assets', to: '.' }];
  const manager = createPluginManager<CLIPluginAPI<AppTools>>();
  manager.addPlugins([
    deployPlugin(),
    createUltramodernReleaseEnvelopePlugin(),
    createDeployOutputAliasesPlugin(),
    createDeployOutputPublicAssetsPlugin(),
  ]);
  const api = {
    getAppContext: () => ({ ...context }),
    updateAppContext: (update: object) => Object.assign(context, update),
    getNormalizedConfig: () => ({
      server: { baseUrl: '/' },
      deploy: {
        node: { publicAssets },
        worker: {
          publicAssets,
          artifacts: missingArtifact ? [{ from: 'missing', to: 'extra' }] : [],
        },
      },
    }),
    isPluginExists: manager.isPluginExists,
    getHooks: () => hooks,
    onBeforeBuild: () => {},
    onAfterBuild: () => {},
    onBeforeDeploy: hooks.onBeforeDeploy.tap,
    deploy: hooks.deploy.tap,
    onAfterDeploy: hooks.onAfterDeploy.tap,
  } as unknown as CLIPluginAPI<AppTools>;
  return manager
    .getPlugins()
    .reduce(
      (ready, plugin) =>
        ready.then(() => plugin.setup?.(api)).then(() => undefined),
      Promise.resolve(),
    )
    .then(() => ({ context, hooks, run: () => deploy(api) }));
};

it.each([targets, [...targets].reverse()].map(order => ({ order })))(
  'publishes isolated artifacts in order $order',
  ({ order }) => {
    const app = JSON.parse(
      fs.readFileSync(path.join(appDirectory, 'package.json'), 'utf8'),
    );
    const snapshots = new Map<Target, string>();
    const publish = (target: Target) =>
      command(target).then(({ context, hooks, run }) => {
        const destination = path.join(output, target);
        let stage: string;
        hooks.onBeforeDeploy.tap(() => {
          stage = getDeployStagingDirectory(context, target);
          expect(path.dirname(stage)).toBe(output);
          expect(stage).not.toBe(destination);
          return fs.promises.writeFile(path.join(stage, 'prepared'), target);
        });
        hooks.onAfterDeploy.tap(() => {
          expect(getDeployStagingDirectory(context, target)).toBe(stage);
          expect(fs.existsSync(destination)).toBe(false);
          expect(fs.readFileSync(path.join(stage, 'prepared'), 'utf8')).toBe(
            target,
          );
          if (target !== 'ghPages') {
            expect(
              fs.readFileSync(path.join(stage, 'public/robots.txt'), 'utf8'),
            ).toBe('declared');
          }
          return Promise.resolve();
        });
        return run().then(() => {
          expect(context.deployOutput).toBeUndefined();
          for (const [sibling, before] of snapshots) {
            expect(digest(path.join(output, sibling))).toBe(before);
          }
          for (const sibling of targets) {
            expect(fs.existsSync(path.join(destination, sibling))).toBe(false);
          }
          snapshots.set(target, digest(destination));
        });
      });
    return order
      .reduce(
        (done, target) => done.then(() => publish(target)),
        Promise.resolve(),
      )
      .then(() => {
        expect(fs.readdirSync(output).sort()).toEqual([...targets].sort());
        expect(
          fs.readFileSync(path.join(output, 'ghPages/index.html'), 'utf8'),
        ).toBe('<h1>static page</h1>');
        expect(
          fs.readFileSync(
            path.join(output, 'ghPages/en/blog/hello/index.html'),
            'utf8',
          ),
        ).toBe('<h1>Hello</h1>');
        expect(
          fs.existsSync(path.join(output, 'cloudflare/server/index.mjs')),
        ).toBe(true);
        expect(
          fs.existsSync(path.join(output, 'cloudflare/wrangler.json')),
        ).toBe(true);
        const node = path.join(output, 'node');
        expect(
          JSON.parse(fs.readFileSync(path.join(node, 'package.json'), 'utf8'))
            .dependencies['app-runtime'],
        ).toBe(app.dependencies['app-runtime']);
        fs.rmSync(path.join(appDirectory, 'node_modules'), { recursive: true });
        expect(
          execaSync(process.execPath, [path.join(node, 'index.js')], {
            stripFinalNewline: false,
          }).stdout,
        ).toBe('booted/');
      });
  },
);

it.each([
  { phase: 'prepare', target: 'node', error: /prepare failed/u },
  {
    phase: 'copy',
    target: 'cloudflare',
    error: /artifacts\[0\]\.from does not exist/u,
  },
  { phase: 'verification', target: 'node', error: /late verification failed/u },
  {
    phase: 'verification',
    target: 'cloudflare',
    error: /late verification failed/u,
  },
  { phase: 'rename', target: 'node', error: /ENOENT.*rename/u },
] as const)(
  'keeps both siblings and the previous $target deployment on $phase failure',
  ({ phase, target, error }) => {
    for (const target of targets) write(`.output/${target}/previous`, target);
    const before = digest(output);
    return command(target, phase === 'copy')
      .then(({ context, hooks, run }) => {
        hooks.onBeforeDeploy.tap(() =>
          phase === 'prepare'
            ? Promise.reject(new Error('prepare failed'))
            : Promise.resolve(),
        );
        hooks.onAfterDeploy.tap(() => {
          const stage = getDeployStagingDirectory(context, target);
          fs.accessSync(
            path.join(
              stage,
              target === 'node' ? 'index.js' : 'server/index.mjs',
            ),
          );
          expect(
            fs.readFileSync(path.join(output, target, 'previous'), 'utf8'),
          ).toBe(target);
          if (phase === 'verification')
            throw new Error('late verification failed');
          return phase === 'rename'
            ? fs.promises.rm(stage, { recursive: true })
            : Promise.resolve();
        });
        return expect(run())
          .rejects.toThrow(error)
          .then(() => {
            expect(context.deployOutput).toBeUndefined();
            expect(digest(output)).toBe(before);
          });
      })
      .then(() => command(target))
      .then(retry => retry.run())
      .then(() => {
        expect(fs.existsSync(path.join(output, target, 'previous'))).toBe(
          false,
        );
        for (const sibling of targets.filter(name => name !== target)) {
          expect(
            fs.readFileSync(path.join(output, sibling, 'previous'), 'utf8'),
          ).toBe(sibling);
        }
      });
  },
);

it('holds the target lock through verification without locking siblings', () => {
  write('.output/node/previous', 'still live');
  return Promise.all([command('node'), command('node'), command('ghPages')])
    .then(([active, contender, independent]) => {
      active.hooks.onAfterDeploy.tap(() => {
        const before = digest(output);
        return expect(contender.run())
          .rejects.toThrow(/node deployment is already in progress/u)
          .then(() => {
            expect(digest(output)).toBe(before);
            expect(contender.context.deployOutput).toBeUndefined();
            return independent.run();
          })
          .then(() => {
            throw new Error('verification rejected');
          });
      });
      return expect(active.run())
        .rejects.toThrow('verification rejected')
        .then(() => {
          expect(
            fs.readFileSync(path.join(output, 'node/previous'), 'utf8'),
          ).toBe('still live');
          expect(
            fs.readFileSync(path.join(output, 'ghPages/index.html'), 'utf8'),
          ).toBe('<h1>static page</h1>');
          expect(fs.readdirSync(output).sort()).toEqual(['ghPages', 'node']);
          return contender.run();
        });
    })
    .then(() => {
      expect(fs.existsSync(path.join(output, 'node/previous'))).toBe(false);
    });
});

it('does not inherit package metadata left in the parent directory', () => {
  write('.output/package.json', '{"name":"stale","type":"commonjs"}');
  return command('node')
    .then(({ run }) => run())
    .then(() => {
      const manifest = fs.readFileSync(
        path.join(output, 'node/package.json'),
        'utf8',
      );
      expect(JSON.parse(manifest)).toMatchObject({
        name: 'deploy-test-prod',
        type: 'module',
      });
    });
});

it('preserves the backup for recovery if the filesystem also rejects rollback', () => {
  write('.output/node/previous', 'only good copy');
  const rename = fs.promises.rename;
  rstest.spyOn(fs.promises, 'rename').mockImplementation((from, to) => {
    if (to === path.join(output, 'node'))
      return Promise.reject(new Error('device busy'));
    return rename(from, to);
  });
  return command('node')
    .then(({ run }) =>
      expect(run()).rejects.toThrow(/Previous output preserved at/u),
    )
    .then(() => {
      expect(fs.readdirSync(output)).toEqual(['.node.deploy']);
      expect(
        fs.readFileSync(
          path.join(output, '.node.deploy/previous/previous'),
          'utf8',
        ),
      ).toBe('only good copy');
    });
});

it.each([
  { entryPath: '../node/previous', urlPath: '/' },
  { entryPath: 'html/main/index.html', urlPath: '/../node' },
])(
  'does not move ghPages HTML across target boundaries: $entryPath → $urlPath',
  route => {
    write('.output/node/previous', 'still live');
    const before = digest(output);
    return command('ghPages')
      .then(({ context, run }) => {
        context.serverRoutes = [{ ...routes[0]!, ...route }];
        return expect(run()).rejects.toThrow(/escapes the ghPages output/u);
      })
      .then(() => {
        expect(digest(output)).toBe(before);
      });
  },
);
