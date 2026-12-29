import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, rs } from '@rstest/core';
import { readHitCount, wrapMutation } from '../core/mutation-runtime.mjs';
import { readSafetyEvidence } from './adapter.mjs';
import { browserOptions } from './browser-coverage.mjs';
import { repo } from './workspace.mjs';

const { BEHAVIOR_VERIFIER_SKIP_BROWSER_PROBES } = process.env;
const probe = BEHAVIOR_VERIFIER_SKIP_BROWSER_PROBES === '1' ? it.skip : it;
const require = createRequire(path.join(repo, 'tests/package.json'));
/** @param {string} f */
const read = f => readFileSync(f, 'utf8');
const script = `function interact() { window.clicks = (window.clicks || 0) + 1 }
document.querySelector('button').addEventListener('click', interact)`;
const map = {
  version: 3,
  sources: ['button.js'],
  sourcesContent: [script],
  names: [],
  mappings: 'AAAA;AACA',
};

// Load a fresh copy of the actual CJS shim just as prepare() does. Only the
// probe's own directory is writable. The server never contacts another origin.
/**
 * @template {{close(): void | Promise<void>}} [B=Awaited<ReturnType<typeof import('puppeteer').launch>>]
 * @param {'hits'|'safety'|'timing'|'coverage'} mode
 * @param {(context: {browser: B, origin: string, close(): Promise<void>, marker: string, coverage: string, safety: string}) => void | Promise<void>} fn
 * @param {boolean} [connect]
 * @param {B} [fakeBrowser]
 */
async function withBrowser(mode, fn, connect = false, fakeBrowser) {
  const resources = new AsyncDisposableStack();
  try {
    const dir = mkdtempSync(path.join(tmpdir(), 'verifier-chromium-'));
    resources.defer(() => rmSync(dir, { recursive: true, force: true }));
    const safety = path.join(dir, 'safety.jsonl');
    const marker = path.join(dir, 'hits');
    const coverage = path.join(dir, 'coverage');
    const before = '1';
    const start = script.indexOf(before);
    const spec = {
      targetRuntime: 'browser',
      start,
      end: start + 1,
      before,
      after: '2',
      markerFile: marker,
    };
    const js =
      (mode === 'hits' ? wrapMutation(script, spec) : script) +
      '\n//# sourceMappingURL=/button.map';
    const server = createServer((req, res) => {
      assert(req.url !== undefined);
      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname === '/button.js') {
        res.setHeader('Content-Type', 'text/javascript');
        res.end(js);
      } else if (pathname === '/button.map') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(map));
      } else if (pathname.startsWith('/rejections/')) {
        // Run as a same-origin document script, not a DevTools evaluation.
        res.setHeader('Content-Type', 'text/html');
        res.end(`<!doctype html><script>
        Promise.reject(Error('caught')).catch(() => {});
        const microtask = Promise.reject(Error('caught in microtask'));
        queueMicrotask(() => microtask.catch(() => {}));
        Promise.reject(Error('allowed-error'));
        Promise.reject(Error('error-reason'));
        Promise.reject({ message: 'object-reason' });
        const late = Promise.reject({ message: 'late-reason' });
        addEventListener('unhandledrejection', e => {
          if (e.promise !== late) return;
          if (location.pathname.endsWith('/late')) setTimeout(() => late.catch(() => {}), 150);
          else window.observed = true;
        });
        addEventListener('rejectionhandled', e => { if (e.promise === late) window.observed = true });
      </script>`);
      } else if (pathname.startsWith('/status/')) {
        res.statusCode = Number(pathname.split('/')[2]);
        res.end();
      } else {
        res.setHeader('Content-Type', 'text/html');
        res.end(
          '<!doctype html><button>Click</button><script src="/button.js"></script>',
        );
      }
    });
    const env = {
      BEHAVIOR_SAFETY_FILE: safety,
      BEHAVIOR_BROWSER_USED_FILE: path.join(dir, 'used'),
      BEHAVIOR_PERTURB_LATENCY_MS: mode === 'timing' ? '200' : undefined,
      BEHAVIOR_PERTURB_STAGGER_MS: mode === 'timing' ? '150' : undefined,
      BEHAVIOR_PERTURB_CPU_RATE: mode === 'timing' ? '4' : undefined,
      BEHAVIOR_BROWSER_COVERAGE_DIR: mode === 'coverage' ? coverage : undefined,
      LAYER3_MUTATION_SPEC: mode === 'hits' ? JSON.stringify(spec) : undefined,
    };
    const previous = Object.fromEntries(
      Object.keys(env).map(k => [k, process.env[k]]),
    );
    resources.defer(() => {
      for (const [k, v] of Object.entries(previous)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    mkdirSync(coverage);
    writeFileSync(safety, '');
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const shim = path.join(dir, 'index.cjs');
    copyFileSync(
      path.join(repo, 'scripts/behavior-verifier/modern/puppeteer-shim.cjs'),
      shim,
    );
    // Puppeteer 26 has read-only ESM exports. Substitute only the acquisition
    // boundary in the simulated CDP and cleanup probes, never the real probes.
    let real = require.resolve('puppeteer');
    if (fakeBrowser !== undefined) {
      real = path.join(dir, 'acquire.cjs');
      writeFileSync(real, 'module.exports = {};');
      require(real)[connect ? 'connect' : 'launch'] = async () => fakeBrowser;
    }
    writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        real,
        ignoreUrls: ['/ignored-url'],
        allowErrors: ['allowed-error', '/allowed-request$/'],
      }),
    );
    resources.use(server);
    resources.defer(() => {
      if (server.listening) server.closeAllConnections();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    /** @type {{connect(): Promise<B>, launch(options: Awaited<ReturnType<typeof browserOptions>> | Record<string, never>): Promise<B>}} */
    const acquisition = require(shim);
    const browserLifetime = resources.use(new AsyncDisposableStack());
    const browser = connect
      ? await acquisition.connect()
      : await acquisition.launch(
          fakeBrowser !== undefined ? {} : await browserOptions(),
        );
    browserLifetime.defer(() => browser.close());
    expect(read(env.BEHAVIOR_BROWSER_USED_FILE)).toBe('1');
    const address = server.address();
    assert(address !== null && typeof address !== 'string');
    await fn({
      browser,
      origin: `http://127.0.0.1:${address.port}`,
      close: browserLifetime.disposeAsync.bind(browserLifetime),
      marker,
      coverage,
      safety,
    });
  } finally {
    await resources.disposeAsync();
  }
}

probe(
  'records filtered safety evidence on initial, new and targetcreated popup pages',
  () =>
    withBrowser('safety', async ({ browser, origin, safety, close }) => {
      const [first] = await browser.pages();
      assert(first);
      await first.goto(origin);
      const next = await browser.newPage();
      const target = browser.waitForTarget(
        /** @param {{url(): string}} t */ t => t.url() === `${origin}/popup`,
      );
      await first.evaluate(() => window.open('/popup', '_blank') !== null);
      const popup = await (await target).page();
      assert(popup);
      for (const [label, page] of Object.entries({
        initial: first,
        new: next,
        popup,
      })) {
        await page.goto(`${origin}/${label}`);
        await page.evaluate(
          /** @param {string} label */ async label => {
            console.error(`Hydration failed: ${label}`);
            console.error('Hydration failed: allowed-error');
            setTimeout(() => {
              throw Error('allowed-error');
            }, 0);
            setTimeout(() => {
              throw Error(`uncaught-${label}`);
            }, 0);
            for (const route of [
              `404/${label}`,
              `500/${label}`,
              '404/ignored-url',
              '500/allowed-request',
            ])
              await fetch(`/status/${route}`);
            // Cross a timer turn so both scheduled throws have been delivered.
            await new Promise(resolve => setTimeout(resolve, 0));
          },
          label,
        );
      }
      await close();
      const records = read(safety)
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(records).toHaveLength(12);
      for (const label of ['initial', 'new', 'popup']) {
        expect(records).toEqual(
          expect.arrayContaining([
            {
              kind: 'pageErrors',
              message: expect.stringContaining(`uncaught-${label}`),
            },
            { kind: 'hydrationErrors', message: `Hydration failed: ${label}` },
            ...[404, 500].map(code => ({
              kind: 'failedRequests',
              message: `${code} ${origin}/status/${code}/${label}`,
            })),
          ]),
        );
      }
    }),
);
probe('reports each global rejection once, even if later handled', () =>
  withBrowser('safety', async ({ browser, origin, safety, close }) => {
    const paths = ['/rejections/open', '/rejections/late'];
    await Promise.all(
      paths.map(async pathname => {
        const page = await browser.newPage();
        await page.goto(origin + pathname);
        await page.waitForFunction(
          () => 'observed' in window && window.observed === true,
        );
        await page.close();
      }),
    );
    await close();
    const { pageErrors } = readSafetyEvidence(safety);
    expect(pageErrors).toHaveLength(6);
    for (const pathname of paths) {
      const open = `（截至观察结束仍未处理） @ ${origin}${pathname}`;
      expect(pageErrors.filter(error => error.endsWith(open))).toContainEqual(
        expect.stringMatching(
          /^unhandledrejection: (?:Error: )?error-reason（/,
        ),
      );
      expect(pageErrors).toContain(`unhandledrejection: object-reason${open}`);
      const status = pathname.endsWith('/late')
        ? `（随后已处理） @ ${origin}${pathname}`
        : open;
      expect(pageErrors).toContain(`unhandledrejection: late-reason${status}`);
    }
  }),
);
probe.each(['page', 'browser'])(
  'flushes mapped coverage of a real button click on %s close',
  teardown =>
    withBrowser('coverage', async ({ browser, origin, close, coverage }) => {
      const page = await browser.newPage();
      await page.goto(origin);
      await page.click('button');
      expect(
        await page.evaluate(() =>
          'clicks' in window ? window.clicks : undefined,
        ),
      ).toBe(1);
      if (teardown === 'page') await page.close();
      else await close();
      /** @type {Array<{url:string, map: typeof map, rawScriptCoverage: import('node:inspector').Profiler.ScriptCoverage}>} */
      const entries = readdirSync(coverage).flatMap(name =>
        JSON.parse(read(path.join(coverage, name))),
      );
      const entry = entries.find(e => e.url === `${origin}/button.js`);
      assert(entry);
      expect(entry.map).toEqual(map);
      expect(
        entry.rawScriptCoverage.functions.find(
          f => f.functionName === 'interact',
        )?.ranges[0]?.count,
      ).toBe(1);
    }),
);
probe(
  'counts only actual mutation executions and accumulates exactly across document reload and close',
  () =>
    withBrowser('hits', async ({ browser, origin, marker, safety, close }) => {
      const page = await browser.newPage();
      /** @type {string[]} */
      const errors = [];
      page.on(
        'pageerror',
        /** @param {unknown} e */ e => errors.push(String(e)),
      );
      page.on(
        'console',
        /** @param {{type(): string, text(): string}} msg */ msg => {
          if (msg.type() === 'error') errors.push(msg.text());
        },
      );
      await page.goto(origin);
      expect(readHitCount(marker, 'button')).toBe(0);
      for (const n of [19, 7]) {
        await page.evaluate(
          /** @param {number} times */ times => {
            for (let i = 0; i < times; i++) {
              const button = document.querySelector('button');
              if (button === null) throw Error('Missing button');
              button.click();
            }
          },
          n,
        );
        expect(
          await page.evaluate(() =>
            'clicks' in window ? window.clicks : undefined,
          ),
        ).toBe(2 * n);
        if (n === 19) await page.reload();
      }
      await page.close();
      await close();
      expect(readHitCount(marker, 'button')).toBe(26);
      expect(errors).toEqual([]);
      expect(read(safety)).toBe('');
    }),
);

probe('delays scripts and staggers subsequent fetches', () =>
  withBrowser('timing', async ({ browser, origin }) => {
    const page = await browser.newPage();
    const start = performance.now();
    await page.goto(origin);
    expect(performance.now() - start).toBeGreaterThanOrEqual(190);
    const durations = await page.evaluate(async () => {
      const times = [];
      for (const url of ['/status/200/a', '/status/200/b']) {
        const start = performance.now();
        await fetch(url);
        times.push(performance.now() - start);
      }
      return times;
    });
    expect(durations[0]).toBeGreaterThanOrEqual(340);
    expect(durations[1]).toBeGreaterThanOrEqual(490);
  }),
);

it('instruments connected pages and continues documents without delay', async () => {
  const session = Object.assign(new EventEmitter(), { send: rs.fn() });
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    browser: () => browser,
    createCDPSession: () => session,
  });
  const browser = Object.assign(new EventEmitter(), {
    pages: () => [page],
    newPage: () => page,
    close() {},
    disconnect() {},
  });
  await withBrowser(
    'timing',
    async ({ close }) => {
      expect(session.send).toHaveBeenCalledWith(
        'Emulation.setCPUThrottlingRate',
        { rate: 4 },
      );
      expect(session.send).toHaveBeenCalledWith('Fetch.enable', {
        patterns: [{ urlPattern: '*' }],
      });
      session.emit('Fetch.requestPaused', {
        resourceType: 'Document',
        requestId: 'doc',
      });
      expect(session.send).toHaveBeenCalledWith('Fetch.continueRequest', {
        requestId: 'doc',
      });
      const [pause] = session.listeners('Fetch.requestPaused');
      assert(pause);
      /** @type {{setTimeout(callback: () => void, ms: number): {unref(): void}}} */
      const timers = globalThis;
      const timer = rs
        .spyOn(timers, 'setTimeout')
        .mockImplementation(resolve => {
          resolve();
          return { unref() {} };
        });
      try {
        for (const resourceType of [
          'XHR',
          'Fetch',
          'Script',
          'XHR',
          'Fetch',
          'Script',
          'XHR',
        ])
          await pause({ resourceType, requestId: resourceType });
        expect(timer.mock.calls.map(([, ms]) => ms)).toEqual([
          200, 350, 500, 650, 800, 950, 200,
        ]);
        session.send.mockRejectedValueOnce(new Error('Session closed'));
        await pause({ resourceType: 'Script', requestId: 'closed' });
        const error = new Error('unexpected continuation failure');
        session.send.mockRejectedValueOnce(error);
        await pause({ resourceType: 'Fetch', requestId: 'failed' });
        await expect(close()).rejects.toBe(error);
      } finally {
        timer.mockRestore();
      }
    },
    true,
    browser,
  );
});

it.each([
  ['launch', 'close'],
  ['connect', 'disconnect'],
])('releases the browser after %s setup fails', async (method, cleanup) => {
  const error = new Error('instrumentation failed');
  const browser = Object.assign(new EventEmitter(), {
    newPage() {},
    pages: rs.fn().mockRejectedValue(error),
    close: rs.fn(),
    disconnect: rs.fn(),
  });
  assert(cleanup === 'close' || cleanup === 'disconnect');
  browser[cleanup].mockRejectedValue(new Error('cleanup failed'));
  await expect(
    withBrowser('timing', () => {}, method === 'connect', browser),
  ).rejects.toBe(error);
  expect(browser[cleanup]).toHaveBeenCalledTimes(1);
  expect(
    browser[cleanup === 'close' ? 'disconnect' : 'close'],
  ).not.toHaveBeenCalled();
});
