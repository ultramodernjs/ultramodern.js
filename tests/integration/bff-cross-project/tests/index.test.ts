import fs from 'node:fs';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import { acquireFixtureLocks } from '../../../utils/fixtureLock';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
const root = path.resolve(__dirname, '..');
const producer = path.join(root, 'bff-api-app');
const clients = ['bff-client-app', 'bff-indep-client-app'];

describe.sequential('native Effect clients across packages', () => {
  const resources = new AsyncDisposableStack();
  let browser: Browser;
  let producerOrigin: string;
  let runningClients = 0;
  beforeAll(async () => {
    const releaseLocks = await acquireFixtureLocks([
      producer,
      ...clients.map(name => path.join(root, name)),
    ]);
    let producerApp: Awaited<ReturnType<typeof modernServe>> | undefined;
    resources.defer(() =>
      killApp(producerApp).then(() =>
        runningClients === 0 ? releaseLocks() : undefined,
      ),
    );
    const build = await modernBuild(producer);
    expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
    const port = await getPort();
    producerOrigin = `http://127.0.0.1:${port}`;
    producerApp = await modernServe(producer, port, {});
    const producerBrowser = await puppeteer.launch(launchOptions);
    resources.defer(() => producerBrowser.close());
    browser = producerBrowser;
  });
  afterAll(() => resources.disposeAsync());

  test('ships the shared contract without generated client or runtime code', () => {
    expect(fs.existsSync(path.join(producer, 'dist-1/client'))).toBe(false);
    expect(fs.existsSync(path.join(producer, 'dist-1/runtime'))).toBe(false);
    const pkg = JSON.parse(
      fs.readFileSync(path.join(producer, 'package.json'), 'utf8'),
    );
    expect(pkg.exports['./effect-contract']).toBe('./shared/effect/api.ts');
    expect(pkg.exports['./runtime']).toBeUndefined();
    expect(pkg.exports['./api/effect/index']).toBeUndefined();
  });

  for (const name of clients) {
    test(`inferred requests work through ${name === 'bff-client-app' ? 'the hosted API' : 'a separate API origin'}`, async () => {
      const appDir = path.join(root, name);
      const env = { MODERN_TEST_API_ORIGIN: producerOrigin };
      const build = await modernBuild(appDir, [], { env });
      expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
      const port = await getPort();
      await using client = new AsyncDisposableStack();
      const app = await modernServe(appDir, port, { env });
      runningClients++;
      client.defer(() =>
        killApp(app).then(() => {
          runningClients--;
        }),
      );
      const page = await browser.newPage();
      client.defer(() => page.close());
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));
      await page.goto(`http://localhost:${port}/effect`, {
        waitUntil: 'networkidle0',
      });
      await page.waitForFunction(() =>
        document
          .querySelector('.effect-context')
          ?.textContent?.startsWith('effect:cs-CZ:00-'),
      );
      expect(await page.$eval('.effect', el => el.textContent)).toBe(
        'effect:Hello get bff-api-app effect',
      );
      expect(await page.$eval('.effect-context', el => el.textContent)).toMatch(
        /^effect:cs-CZ:00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
      );
      expect(errors).toEqual([]);
      if (name === 'bff-client-app') {
        const denied = await fetch(
          `http://localhost:${port}/api-app/effect/hello`,
        );
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({
          code: 'BFF_CROSS_PROJECT_POLICY_DENIED',
        });
      }
    });
  }
});
