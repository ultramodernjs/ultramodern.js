import os from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { createDeployOutputPublicAssetsPlugin } from '../../src/deploy-output/plugin';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
});

function producer({ exposes, css }: { exposes: boolean; css: boolean }) {
  const appDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'node-federation-'),
  );
  roots.push(appDirectory);
  const stagingDirectory = path.join(appDirectory, '.output', '.node-test');
  fs.mkdirSync(stagingDirectory, { recursive: true });
  const file = (name: string) => path.join(stagingDirectory, name);
  const routeManifest = JSON.stringify({
    routeAssets: {
      secret: {
        referenceCssAssets: css ? ['global.css'] : [],
        assets: css ? ['global.css', 'widget.css', 'page.js'] : ['page.js'],
      },
    },
  });
  fs.writeFileSync(file('routes-manifest.json'), routeManifest);
  fs.writeFileSync(
    file('mf-manifest.json'),
    JSON.stringify({
      exposes: exposes ? [{ path: './Widget' }] : [],
      remotes: [{ name: 'other' }],
    }),
  );
  const hooks: (() => Promise<void>)[] = [];
  createDeployOutputPublicAssetsPlugin().setup({
    getAppContext: () => ({
      appDirectory,
      metaName: 'modern-js',
      deployTarget: { target: 'node', explicit: true },
      deployOutput: { target: 'node', stagingDirectory },
    }),
    getNormalizedConfig: () => ({}),
    onAfterDeploy: hook => hooks.push(hook),
  });
  return Array.fromAsync(hooks, hook => hook()).then(() => {
    expect(fs.readFileSync(file('routes-manifest.json'), 'utf8')).toBe(
      routeManifest,
    );
    return file('mf-route-css.json');
  });
}

it('projects only deduplicated route styles from a producer, without exposing its route graph', () =>
  producer({ exposes: true, css: true }).then(projection => {
    expect(fs.readFileSync(projection, 'utf8')).toBe(
      '{"css":["global.css","widget.css"]}',
    );
  }));

it('omits the projection for a consumer and a producer with no styles', () =>
  Array.fromAsync(
    [
      { exposes: false, css: true },
      { exposes: true, css: false },
    ],
    options =>
      producer(options).then(file =>
        expect(fs.promises.stat(file)).rejects.toMatchObject({
          code: 'ENOENT',
        }),
      ),
  ).then(() => undefined));
