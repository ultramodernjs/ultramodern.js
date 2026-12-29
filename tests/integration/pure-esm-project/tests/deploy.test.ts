import { fs as fse } from '@modern-js/utils';
import path from 'path';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  modernBuild,
  runContinuousTask,
  runModernCommand,
} from '../../../utils/modernTestUtils';

const sourceAppDir = path.resolve(__dirname, '../');
const requiredWorkspacePackages = [
  '@modern-js/app-tools',
  '@modern-js/plugin-bff',
  '@modern-js/server-utils',
];

async function checkAppRun(host: string) {
  // Page render
  const page = await fetch(`${host}/`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<div id="item">');

  // Loader
  const loader = await fetch(`${host}/?__loader=page&name=name`);
  expect(loader.status).toBe(200);
  expect(await loader.text()).toContain(
    JSON.stringify({ name: 'name', age: 18 }),
  );

  // API
  const api = await fetch(`${host}/api/info`);
  expect(api.status).toBe(200);
  expect(await api.json()).toEqual({
    company: 'bytedance',
    addRes: 3,
    url: '/api/info',
    user: 'modern.js',
  });
}

// bff project's dependencies is more complex, so use bff project to test
describe('deploy', () => {
  const apps = new Set<import('node:child_process').ChildProcess>();
  let appDir: string;
  let isolatedApp: Awaited<ReturnType<typeof createIsolatedTestApp>>;

  beforeAll(async () => {
    isolatedApp = await createIsolatedTestApp(sourceAppDir, {
      prefix: '.pure-esm-deploy-',
    });
    appDir = isolatedApp.appDir;

    const build = await modernBuild(appDir, [], {
      env: {
        TEST_DIST: 'dist-deploy',
        TEST_BUNDLE_SERVER: 'false',
      },
      requiredWorkspacePackages,
    });
    expect(build.code, build.stderr || build.stdout).toBe(0);
  });

  afterAll(async () => {
    await Promise.all([...apps].map(x => killApp(x, true)));
    await isolatedApp.cleanup();
  });

  test('support server when deploy target is node', async () => {
    const result = await runModernCommand(['deploy', '--skip-build'], {
      cwd: appDir,
      requiredWorkspacePackages,
      env: {
        NODE_ENV: 'production',
        TEST_DIST: 'dist-deploy',
        MODERNJS_DEPLOY: 'node',
      },
    });
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const outputDirectory = path.join(appDir, '.output', 'node');
    const staticDirectory = path.join(outputDirectory, 'static');
    const htmlDirectory = path.join(outputDirectory, 'html');
    const apiFile = path.join(outputDirectory, 'api/lambda/index.js');
    const bootstrapPath = path.join(outputDirectory, 'index.js');

    expect(await fse.pathExists(staticDirectory)).toBe(true);
    expect(await fse.pathExists(htmlDirectory)).toBe(true);
    expect(await fse.pathExists(apiFile)).toBe(true);
    expect(await fse.pathExists(bootstrapPath)).toBe(true);

    // The SSR bundle must not leave a bare require on this transitive package.
    const outputScripts = (
      await fse.readdir(outputDirectory, { recursive: true })
    )
      .map(file => path.join(outputDirectory, String(file)))
      .filter(
        file =>
          /\.(c?js|mjs)$/.test(file) &&
          !file.split(path.sep).includes('node_modules'),
      );
    for (const file of outputScripts) {
      const content = await fse.readFile(file, 'utf-8');
      expect(content).not.toContain('require("@modern-js/server-runtime")');
      expect(content).not.toContain("require('@modern-js/server-runtime')");
    }
    // check server run
    const port = await getPort();
    const app = await runContinuousTask(
      [path.relative(appDir, bootstrapPath)],
      undefined,
      {
        cwd: appDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: port,
        },
        waitMessage: /Server is listening on/i,
      },
    );
    apps.add(app);
    await checkAppRun(`http://localhost:${port}`);
    await killApp(app, true);
    apps.delete(app);
  });
});
