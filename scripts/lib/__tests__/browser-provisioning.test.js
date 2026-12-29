const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  browserCacheKey,
  browserCachePath,
  installBrowsers,
  provisionBrowsers,
  writeGithubEnv,
} = require('../browser-provisioning');

/**
 * @param {string} root
 * @param {string} name
 * @param {string} version
 */
function makeRuntime(root, name, version) {
  const runtimeDir = path.join(root, name);
  const packageDir = path.join(runtimeDir, 'node_modules/playwright');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({ bin: { playwright: 'cli.js' }, name: 'playwright', version }),
  );
  return runtimeDir;
}

/** @param {(root: string) => void} fn */
function withRuntimes(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-provisioning-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

test('resolve writes the version, cache key and cache path the workflow restores', () =>
  withRuntimes(root => {
    const runtime = makeRuntime(root, 'a', '1.64.1');
    const output = path.join(root, 'github-output');
    provisionBrowsers(['--resolve', '--runtime', runtime], {
      environment: {
        GITHUB_OUTPUT: output,
        PLAYWRIGHT_BROWSERS_PATH: path.join(root, 'browsers'),
        RUNNER_OS: 'Linux',
      },
    });
    assert.equal(
      fs.readFileSync(output, 'utf8'),
      `cache_key=playwright-chromium-1.64.1-Linux\ncache_path=${path.join(root, 'browsers')}\nversion=1.64.1\n`,
    );
  }));

test('runtimes that resolve different playwright versions fail with both paths', () =>
  withRuntimes(root => {
    const a = makeRuntime(root, 'a', '1.64.1');
    const b = makeRuntime(root, 'b', '1.60.0');
    assert.throws(
      () =>
        provisionBrowsers(['--resolve', '--runtime', a, '--runtime', b], {
          environment: { RUNNER_OS: 'Linux' },
        }),
      error =>
        error instanceof Error &&
        error.message.includes(`${b} resolves playwright 1.60.0`) &&
        error.message.includes(`${a} resolves 1.64.1`),
    );
  }));

test('a runtime without playwright names the missing install', () =>
  withRuntimes(root => {
    assert.throws(
      () =>
        provisionBrowsers(['--resolve', '--runtime', path.join(root, 'none')], {
          environment: { RUNNER_OS: 'Linux' },
        }),
      /Playwright is not installed at .*pnpm install --frozen-lockfile/u,
    );
  }));

test('the runtime CLI installs Chromium with OS packages only when needed', () =>
  withRuntimes(root => {
    const installed = 'All system dependencies are installed.';
    /** @type {[NodeJS.Platform, string, number, string][]} */
    const cases = [
      ['linux', installed, 1, 'install --with-deps chromium'],
      ['linux', installed, 0, 'install chromium'],
      ['linux', 'apt-get update', 0, 'install --with-deps chromium'],
      ['darwin', '', 0, 'install chromium'],
      ['win32', '', 0, 'install chromium'],
    ];
    for (const [i, [platform, report, status, expected]] of cases.entries()) {
      const runtime = makeRuntime(root, `${platform}-${i}`, '1.64.1');
      fs.writeFileSync(
        path.join(runtime, 'node_modules/playwright/cli.js'),
        `const args = process.argv.slice(2).join(' ');
         if (${platform === 'linux'} && args === 'install-deps --dry-run chromium') {
           console.log(${JSON.stringify(report)});
           process.exitCode = ${status};
         } else {
           require('node:fs').appendFileSync('installed', args);
         }`,
      );
      installBrowsers({ runtimeDirs: [runtime], version: '1.64.1' }, { platform });
      assert.equal(
        fs.readFileSync(path.join(runtime, 'installed'), 'utf8'),
        expected,
      );
    }
  }));

test('install rejects a changed runtime before launching its CLI', () =>
  withRuntimes(root => {
    const runtime = makeRuntime(root, 'a', '1.64.1');
    const marker = path.join(root, 'launched');
    fs.writeFileSync(
      path.join(runtime, 'node_modules/playwright/cli.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`,
    );
    assert.throws(
      () =>
        provisionBrowsers(['--install', '--runtime', runtime, '--version', '1.64.0']),
      /Installed playwright 1\.64\.1 .* is not the 1\.64\.0 that keyed the browser cache/u,
    );
    assert.equal(fs.existsSync(marker), false);
  }));

test('install surfaces a failing playwright CLI', () =>
  withRuntimes(root => {
    const runtime = makeRuntime(root, 'a', '1.64.1');
    fs.writeFileSync(
      path.join(runtime, 'node_modules/playwright/cli.js'),
      'process.exit(3)',
    );
    assert.throws(
      () =>
        installBrowsers(
          { runtimeDirs: [runtime], version: '1.64.1' },
          { platform: 'linux' },
        ),
      /playwright install --with-deps chromium failed in .* with exit code 3/u,
    );
  }));

test('argument parsing requires one mode, a runtime and a carried version', () => {
  assert.throws(() => provisionBrowsers(['--runtime', 'x']), /exactly one/u);
  assert.throws(
    () => provisionBrowsers(['--resolve', '--install', '--runtime', 'x']),
    /exactly one/u,
  );
  assert.throws(() => provisionBrowsers(['--resolve']), /requires --runtime/u);
  assert.throws(
    () => provisionBrowsers(['--install', '--runtime', 'x']),
    /--install requires --version/u,
  );
  assert.throws(
    () =>
      provisionBrowsers(['--resolve', '--runtime', 'x', '--version', '1.0.0']),
    /--version applies only to --install/u,
  );
  assert.throws(
    () => provisionBrowsers(['--resolve', '--runtime', 'x', '--unknown']),
    /Unknown option '--unknown'/u,
  );
});

test('cache key and path follow the playwright version and registry directory', () => {
  assert.throws(
    () => browserCacheKey({ runnerOs: 'Linux', version: '^1.64.1' }),
    /exact playwright version/u,
  );
  assert.throws(
    () => browserCacheKey({ runnerOs: 'Linux OS', version: '1.64.1' }),
    /simple runner OS name/u,
  );
  const home = path.join(path.sep, 'home', 'runner');
  assert.equal(
    browserCachePath({ environment: {}, homedir: home, platform: 'linux' }),
    path.join(home, '.cache', 'ms-playwright'),
  );
  assert.equal(
    browserCachePath({ environment: {}, homedir: home, platform: 'darwin' }),
    path.join(home, 'Library', 'Caches', 'ms-playwright'),
  );
  assert.equal(
    browserCachePath({
      environment: { LOCALAPPDATA: path.join(home, 'Local') },
      homedir: home,
      platform: 'win32',
    }),
    path.join(home, 'Local', 'ms-playwright'),
  );
  assert.throws(
    () =>
      browserCachePath({
        environment: { PLAYWRIGHT_BROWSERS_PATH: '0' },
        homedir: home,
        platform: 'linux',
      }),
    /PLAYWRIGHT_BROWSERS_PATH=0/u,
  );
});

test('writeGithubEnv exports to later steps and fails without GITHUB_ENV', () =>
  withRuntimes(root => {
    const githubEnv = path.join(root, 'github-env');
    const browsersPath = path.join(root, 'ms-playwright');
    writeGithubEnv(
      { PLAYWRIGHT_BROWSERS_PATH: browsersPath },
      { GITHUB_ENV: githubEnv },
    );
    assert.equal(
      fs.readFileSync(githubEnv, 'utf8'),
      `PLAYWRIGHT_BROWSERS_PATH=${browsersPath}\n`,
    );
    assert.throws(
      () => writeGithubEnv({ PLAYWRIGHT_BROWSERS_PATH: browsersPath }, {}),
      /GITHUB_ENV is not set, so PLAYWRIGHT_BROWSERS_PATH cannot reach the later steps/u,
    );
    assert.throws(
      () =>
        writeGithubEnv(
          { PLAYWRIGHT_BROWSERS_PATH: `${browsersPath}\nNODE_OPTIONS=x` },
          { GITHUB_ENV: githubEnv },
        ),
      /must be a single line/u,
    );
  }));
