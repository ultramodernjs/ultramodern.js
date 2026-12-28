import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const requireFromTests = createRequire(
  new URL('../../../tests/package.json', import.meta.url),
);

// With --single-process, pages share a V8 isolate: stopping coverage on one drains it for all.
const SILENT_MAC_FLAGS = ['--disable-crash-reporter', '--disable-breakpad'];

export async function browserOptions() {
  /** @type {import('../../../tests/utils/modernTestHost').ModernTestHost} */
  const { launchOptions } = requireFromTests('./utils/modernTestUtils');
  if (process.platform === 'darwin') {
    const args = [...(launchOptions.args ?? [])];
    for (const flag of SILENT_MAC_FLAGS) {
      if (!args.includes(flag)) args.push(flag);
    }
    /** @satisfies {import('puppeteer').LaunchOptions} */
    const overrides = { headless: 'shell', pipe: true, args };
    // Preserve the fork's lazy Playwright executablePath until launch.
    return Object.assign(
      Object.defineProperties(
        {},
        Object.getOwnPropertyDescriptors(launchOptions),
      ),
      overrides,
    );
  }
  return launchOptions;
}

/**
 * @param {string} app
 * @param {string} visit
 * @param {NodeJS.ProcessEnv} env
 * @param {Awaited<ReturnType<typeof browserOptions>>} options
 */
export async function capture(app, visit, env, options) {
  /** @type {typeof import('puppeteer')} */
  const puppeteer = requireFromTests('puppeteer');
  /** @type {import('../../../tests/utils/modernTestHost').ModernTestHost} */
  const { killApp, getPort } = requireFromTests('./utils/modernTestUtils');
  const port = await getPort();
  const cli = fileURLToPath(
    new URL(
      '../../../tests/node_modules/@modern-js/app-tools/bin/modern.js',
      import.meta.url,
    ),
  );
  const server = spawn(process.execPath, [cli, 'dev'], {
    cwd: app,
    env: {
      ...process.env,
      ...env,
      PORT: String(port),
      NODE_ENV: 'development',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      let log = '';
      /** @param {Buffer} chunk */
      const started = chunk => {
        log = (log + chunk).slice(-8192);
        if (/> Local:/i.test(log)) resolve(undefined);
      };
      server.stdout.on('data', started);
      server.stderr.on('data', started);
      server.once('error', reject);
      server.once('exit', code =>
        reject(new Error(`Dev server exited (${code}): ${log}`)),
      );
    });
    browser = await puppeteer.launch(options);
    const page = await browser.newPage();
    await page.coverage.startJSCoverage({
      resetOnNavigation: false,
      includeRawScriptCoverage: true,
    });
    const response = await page.goto(`http://localhost:${port}${visit}`, {
      waitUntil: 'networkidle0',
    });
    assert.ok(response, 'Navigation returned no response');
    assert.ok(response.ok(), `Navigation failed: ${response.status()}`);
    const scripts = await page.coverage.stopJSCoverage();
    const entries = [];
    for (const script of scripts) {
      const ref = script.text.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
      if (ref === undefined || ref === '') continue;
      const url = new URL(ref, script.url);
      if (url.protocol !== 'data:' && url.origin !== new URL(page.url()).origin)
        continue;
      const res = await fetch(url);
      assert.ok(res.ok, `Cannot read source map for ${script.url}`);
      entries.push({ ...script, map: await res.json() });
    }
    return entries;
  } finally {
    try {
      await browser?.close();
    } finally {
      if (
        server.exitCode === null &&
        server.pid !== undefined &&
        server.pid !== 0
      )
        await killApp({ pid: server.pid });
    }
  }
}
