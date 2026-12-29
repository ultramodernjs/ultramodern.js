import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDeployOutputPublicAssetsPlugin } from '../../src/deploy-output/plugin';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(root => fs.rm(root, { recursive: true })),
  );
});

async function producer({ exposes, css }: { exposes: boolean; css: boolean }) {
  const appDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'node-federation-'),
  );
  roots.push(appDirectory);
  const stagingDirectory = path.join(appDirectory, '.output', '.node-test');
  await fs.mkdir(stagingDirectory, { recursive: true });
  const file = (name: string) => path.join(stagingDirectory, name);
  const routeManifest = JSON.stringify({
    routeAssets: {
      secret: {
        referenceCssAssets: css ? ['global.css'] : [],
        assets: css ? ['global.css', 'widget.css', 'page.js'] : ['page.js'],
      },
    },
  });
  await fs.writeFile(file('routes-manifest.json'), routeManifest);
  await fs.writeFile(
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
  for (const hook of hooks) await hook();
  expect(await fs.readFile(file('routes-manifest.json'), 'utf8')).toBe(
    routeManifest,
  );
  return file('mf-route-css.json');
}

it('projects only deduplicated route styles from a producer, without exposing its route graph', async () => {
  const projection = await producer({ exposes: true, css: true });
  expect(await fs.readFile(projection, 'utf8')).toBe(
    '{"css":["global.css","widget.css"]}',
  );
});

it('omits the projection for a consumer and a producer with no styles', async () => {
  for (const options of [
    { exposes: false, css: true },
    { exposes: true, css: false },
  ]) {
    await expect(fs.stat(await producer(options))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }
});
