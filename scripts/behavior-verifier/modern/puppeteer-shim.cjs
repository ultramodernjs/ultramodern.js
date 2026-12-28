// Installed only in an isolated tests/node_modules/puppeteer directory.
const { randomUUID } = require('node:crypto');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isPatterns(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function readSettings() {
  /** @type {unknown} */
  const settings = JSON.parse(
    readFileSync(path.join(__dirname, 'settings.json'), 'utf8'),
  );
  if (
    settings === null ||
    typeof settings !== 'object' ||
    !('real' in settings) ||
    typeof settings.real !== 'string' ||
    !path.isAbsolute(settings.real) ||
    !('ignoreUrls' in settings) ||
    !isPatterns(settings.ignoreUrls) ||
    !('allowErrors' in settings) ||
    !isPatterns(settings.allowErrors)
  ) {
    throw new TypeError('Invalid Puppeteer settings.json');
  }
  const { real, ignoreUrls, allowErrors } = settings;
  return { real, ignoreUrls, allowErrors };
}

const { real, ignoreUrls, allowErrors } = readSettings();
/**
 * @typedef {import('puppeteer').Browser} Browser
 * @typedef {import('puppeteer').Page} Page
 * @typedef {import('puppeteer').Frame | import('puppeteer').WebWorker} ObservedTarget
 * @typedef {typeof import('puppeteer')} Puppeteer
 * @typedef {{rejectionId: string, reason: string, url: string}} Rejection
 * @typedef {'pageErrors' | 'failedRequests' | 'hydrationErrors'} FailureKind
 * @typedef {(kind: FailureKind, message: string, extra?: Rejection) => void} RecordFailure
 * @typedef {(event: {kind: 'rejectionHandled', rejectionId: string} | ({kind: FailureKind, message: string} & Partial<Rejection>)) => void} AppendEvent
 * @type {Puppeteer & {createClientError(details: import('puppeteer').Protocol.Runtime.ExceptionDetails): Error}}
 */
const puppeteer = require(real);

/**
 * @param {string} pattern
 * @returns {(value: string) => boolean}
 */
function matcher(pattern) {
  const explicit = pattern.match(/^\/(.*)\/([imsu]*)$/);
  if (explicit?.[1] !== undefined) {
    const regex = new RegExp(explicit[1], explicit[2]);
    return value => regex.test(value);
  }
  return value => value.includes(pattern);
}

const ignore = ignoreUrls.map(matcher);
const allow = allowErrors.map(matcher);

/**
 * @param {Page} page
 * @param {RecordFailure} record
 * @param {AppendEvent} append
 */
function observePageErrors(page, record, append) {
  const browser = page.browser();
  if (!('protocol' in browser) || browser.protocol !== 'cdp') {
    page.on('pageerror', error => record('pageErrors', String(error)));
    return;
  }
  // Reuse the sessions that feed Puppeteer's pageerror, including workers.
  // A second Runtime.enable could replay exceptions from before observation.
  const observed = new WeakSet();
  /**
   * @param {ObservedTarget} target
   */
  function observeTarget(target) {
    // CDP frames expose the existing session; other protocols do not.
    if (!('client' in target) || typeof target.client?.on !== 'function') {
      throw new TypeError('Expected an existing Puppeteer CDP session');
    }
    const { client } = target;
    if (observed.has(client)) return;
    observed.add(client);
    const session = randomUUID();
    client.on('Runtime.exceptionThrown', ({ exceptionDetails: details }) => {
      const message = String(puppeteer.createClientError(details));
      if (!/^Uncaught \(in promise\)(?:\s|$)/.test(details.text)) {
        record('pageErrors', message);
        return;
      }
      // Read the preview without calling getters or handling the promise.
      const reason =
        details.exception?.preview?.properties.find(
          p => p.name === 'message' && p.type === 'string',
        )?.value ?? message;
      record('pageErrors', message, {
        rejectionId: `${session}:${details.exceptionId}`,
        reason,
        url: target.url(),
      });
    });
    client.on('Runtime.exceptionRevoked', ({ exceptionId }) => {
      append({
        kind: 'rejectionHandled',
        rejectionId: `${session}:${exceptionId}`,
      });
    });
  }
  observeTarget(page.mainFrame());
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) observeTarget(frame);
  });
  page.on('workercreated', observeTarget);
  for (const worker of page.workers()) observeTarget(worker);
}

/**
 * @param {Page} page
 * @param {string} file
 */
function observe(page, file) {
  /** @type {AppendEvent} */
  const append = event => appendFileSync(file, JSON.stringify(event) + '\n');
  /**
   * @param {FailureKind} kind
   * @param {string} message
   * @param {Rejection} [extra]
   */
  function record(kind, message, extra) {
    // Match the original guard message, not diagnostic text.
    if (!allow.some(matches => matches(message))) {
      append({ kind, message, ...extra });
    }
  }
  observePageErrors(page, record, append);
  page.on('response', response => {
    const url = response.url();
    if (
      response.status() >= 400 &&
      new URL(url).pathname !== '/favicon.ico' &&
      !ignore.some(matches => matches(url))
    ) {
      record('failedRequests', response.status() + ' ' + url);
    }
  });
  page.on('console', msg => {
    if (
      msg.type() === 'error' &&
      /hydration failed|did not match|error while hydrating/i.test(msg.text())
    ) {
      record('hydrationErrors', msg.text());
    }
  });
}

/**
 * @param {string} scriptUrl
 * @param {() => string | Promise<string>} readText
 */
async function fetchSourceMap(scriptUrl, readText) {
  try {
    const text = await readText();
    const ref = text.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
    if (ref === undefined) return null;
    const url = new URL(ref, scriptUrl);
    if (url.protocol !== 'data:' && url.origin !== new URL(scriptUrl).origin)
      return null;
    // Fetch outside the page so network assertions see only application traffic.
    const response = await fetch(url);
    if (!response.ok) return null;
    /** @type {unknown} */
    const map = await response.json();
    return typeof map === 'object' &&
      map !== null &&
      'version' in map &&
      map.version === 3 &&
      'sources' in map &&
      Array.isArray(map.sources) &&
      'mappings' in map &&
      typeof map.mappings === 'string'
      ? map
      : null;
  } catch {
    // Navigation can evict a response body, or teardown can stop its server.
    return null;
  }
}

/**
 * @param {Page} page
 * @param {Map<string, ReturnType<typeof fetchSourceMap>>} maps
 * @param {string} dir
 */
async function writePageCoverage(page, maps, dir) {
  const scripts = await page.coverage.stopJSCoverage();
  const entries = [];
  for (const { url, text, rawScriptCoverage } of scripts) {
    const map =
      (await maps.get(url)) ?? (await fetchSourceMap(url, () => text));
    if (map !== null) entries.push({ url, text, map, rawScriptCoverage });
  }
  if (entries.length > 0) {
    writeFileSync(
      path.join(dir, `browser-${randomUUID()}.json`),
      JSON.stringify(entries),
    );
  }
}

/**
 * @param {Page['close']} close
 * @param {() => void | Promise<void>} flush
 * @returns {Page['close']}
 */
function flushBeforeClose(close, flush) {
  return async (...args) => {
    try {
      await flush();
    } finally {
      await close(...args);
    }
  };
}

/**
 * @param {Browser} browser
 * @param {(page: Page) => void | Promise<void>} configure
 * @param {() => unknown} [flush]
 */
async function instrumentPages(browser, configure, flush) {
  /** @type {WeakMap<Page, Promise<void>>} */
  const instrumented = new WeakMap();
  /** @type {Set<Promise<Page | null | void>>} */
  const pending = new Set();
  /** @type {unknown} */
  let failure;
  /** @param {Page} page */
  async function instrumentPage(page) {
    if (page.isClosed()) return page;
    if (!instrumented.has(page)) {
      instrumented.set(
        page,
        Promise.resolve().then(() => configure(page)),
      );
    }
    try {
      await instrumented.get(page);
    } catch (error) {
      if (!page.isClosed() && !isTargetClosed(error)) throw error;
    }
    return page;
  }
  browser.on('targetcreated', target => {
    if (target.type() !== 'page') return;
    const setup = target
      .page()
      .then(page => (page === null ? null : instrumentPage(page)))
      .catch(error => {
        // A popup may disappear before Puppeteer can even acquire its page.
        if (!isTargetClosed(error) && browser.targets().includes(target))
          failure ??= error;
      });
    pending.add(setup);
    setup.then(() => pending.delete(setup));
  });
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => instrumentPage(await newPage(...args));
  await Promise.all((await browser.pages()).map(instrumentPage));
  const finish = async () => {
    await Promise.all(pending);
    await flush?.();
    if (failure !== undefined) throw failure;
  };
  browser.close = flushBeforeClose(browser.close.bind(browser), finish);
  browser.disconnect = flushBeforeClose(
    browser.disconnect.bind(browser),
    finish,
  );
}

/**
 * @param {Browser} browser
 * @param {string} dir
 */
async function captureBrowserCoverage(browser, dir) {
  /** @type {Set<() => Promise<void> | undefined>} */
  const active = new Set();
  await instrumentPages(
    browser,
    async page => {
      /** @type {Map<string, ReturnType<typeof fetchSourceMap>>} */
      const maps = new Map();
      page.on('response', response => {
        if (
          response.status() < 400 &&
          (response.request().resourceType() === 'script' ||
            /javascript|ecmascript/i.test(
              response.headers()['content-type'] ?? '',
            ))
        ) {
          const url = response.url();
          if (!maps.has(url)) {
            const pending = fetchSourceMap(url, () => response.text());
            maps.set(url, pending);
            // A reload can supply a response whose earlier body was evicted.
            pending.then(map => {
              if (map === null) maps.delete(url);
            });
          }
        }
      });
      await page.coverage.startJSCoverage({
        resetOnNavigation: false,
        includeRawScriptCoverage: true,
      });
      /** @type {Promise<void> | undefined} */
      let flushing;
      function flush() {
        if (flushing === undefined && !page.isClosed()) {
          flushing = writePageCoverage(page, maps, dir).finally(() =>
            active.delete(flush),
          );
        }
        return flushing;
      }
      active.add(flush);
      page.close = flushBeforeClose(page.close.bind(page), flush);
    },
    flushPages,
  );

  async function flushPages() {
    const results = await Promise.allSettled([...active].map(flush => flush()));
    const failure = results.find(result => result.status === 'rejected');
    if (failure !== undefined) throw failure.reason;
  }
}

/** @param {unknown} error */
function errorMessage(error) {
  return typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message)
    : '';
}

/** @param {unknown} error */
function isTargetClosed(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'TargetCloseError'
  );
}

/** @param {string | undefined} value */
function positiveTimeout(value) {
  if (value === undefined) return undefined;
  const ms = Number(value);
  if (/^\d+$/.test(value) && Number.isSafeInteger(ms) && ms > 0) return ms;
  return undefined;
}

/**
 * @param {Pick<Page, 'close'>} target
 * @param {number} timeoutMs
 * @param {() => void} [onTimeout]
 */
function limitClose(target, timeoutMs, onTimeout) {
  const close = target.close.bind(target);
  target.close = async (...args) => {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    try {
      /** @type {Promise<void>} */
      const timeout = new Promise(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      });
      return await Promise.race([close(...args), timeout.then(onTimeout)]);
    } finally {
      clearTimeout(timer);
    }
  };
}

// Serialized by Puppeteer. Each frame/document has its own cumulative counter.
// Publish partial batches at the end of the JS turn: on reload, Chromium can
// destroy the execution context before Puppeteer delivers a pagehide binding.
/** @returns {[string, number]} */
function installDocumentReporter() {
  /** @type {typeof globalThis & {
   * __BEHAVIOR_MUTATION_REPORT__?: (() => void) & {token: string},
   * __BEHAVIOR_MUTATION_NOTIFY__?: (token: string, total: number | undefined) => void,
   * __BEHAVIOR_MUTATION_HITS__?: number
   * }} */
  const g = globalThis;
  if (g.__BEHAVIOR_MUTATION_REPORT__ === undefined) {
    const token = g.crypto.getRandomValues(new Uint32Array(4)).join('-');
    let queued = false;
    const publish = () =>
      g.__BEHAVIOR_MUTATION_NOTIFY__?.(token, g.__BEHAVIOR_MUTATION_HITS__);
    const report = () => {
      const total = g.__BEHAVIOR_MUTATION_HITS__;
      if (total !== undefined && (total <= 16 || total % 256 === 0)) publish();
      else if (!queued) {
        queued = true;
        Promise.resolve().then(() => {
          queued = false;
          publish();
        });
      }
    };
    report.token = token;
    g.__BEHAVIOR_MUTATION_REPORT__ = report;
    g.addEventListener('pagehide', publish);
  }
  return [
    g.__BEHAVIOR_MUTATION_REPORT__.token,
    g.__BEHAVIOR_MUTATION_HITS__ ?? 0,
  ];
}

/**
 * @param {Page} page
 * @param {string} markerFile
 * @param {Set<() => Promise<void> | undefined>} active
 */
async function trackMutationHits(page, markerFile, active) {
  /** @type {Map<string, number>} */
  const seen = new Map();
  /**
   * @param {string} token
   * @param {number} total
   */
  function record(token, total) {
    const previous = seen.get(token) ?? 0;
    if (!Number.isSafeInteger(total) || total <= previous) return;
    appendFileSync(markerFile, `${total - previous}\n`);
    seen.set(token, total);
  }
  let gone = false;
  const forget = () => {
    gone = true;
    active.delete(flush);
  };
  page.once('close', forget);
  page.once('error', forget); // Crashed renderer
  async function flush() {
    if (gone || page.isClosed()) return;
    await Promise.all(
      page.frames().map(async frame => {
        let snapshot;
        try {
          snapshot = await frame.evaluate(installDocumentReporter);
        } catch (error) {
          if (
            gone ||
            page.isClosed() ||
            frame.detached ||
            isTargetClosed(error) ||
            /Execution context was destroyed|Cannot find context with specified id/.test(
              errorMessage(error),
            )
          )
            return;
          throw error;
        }
        record(...snapshot);
      }),
    );
  }
  // instrumentPages memoizes setup even when newPage races targetcreated.
  await page.exposeFunction('__BEHAVIOR_MUTATION_NOTIFY__', record);
  await page.evaluateOnNewDocument(installDocumentReporter);
  await flush(); // Also install on existing documents and pick up early hits.
  if (!gone) active.add(flush);
  page.close = flushBeforeClose(page.close.bind(page), flush);
}

/**
 * @param {Browser} browser
 */
async function configureMutationPages(browser) {
  /** @type {unknown} */
  const spec = JSON.parse(process.env['LAYER3_MUTATION_SPEC'] ?? 'null');
  const markerFile =
    typeof spec === 'object' &&
    spec !== null &&
    'targetRuntime' in spec &&
    spec.targetRuntime === 'browser' &&
    'markerFile' in spec &&
    typeof spec.markerFile === 'string' &&
    spec.markerFile !== ''
      ? spec.markerFile
      : undefined;
  const defaultTimeoutMs = positiveTimeout(
    process.env['BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS'],
  );
  const navigationTimeoutMs = positiveTimeout(
    process.env['BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS'],
  );
  const closeTimeoutMs = positiveTimeout(
    process.env['BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS'],
  );
  if (
    markerFile === undefined &&
    defaultTimeoutMs === undefined &&
    navigationTimeoutMs === undefined &&
    closeTimeoutMs === undefined
  )
    return;

  /** @type {Set<() => Promise<void> | undefined>} */
  const active = new Set();
  await instrumentPages(
    browser,
    async page => {
      if (markerFile !== undefined)
        await trackMutationHits(page, markerFile, active);
      if (
        defaultTimeoutMs !== undefined &&
        typeof page.setDefaultTimeout === 'function'
      )
        page.setDefaultTimeout(defaultTimeoutMs);
      if (
        navigationTimeoutMs !== undefined &&
        typeof page.setDefaultNavigationTimeout === 'function'
      )
        page.setDefaultNavigationTimeout(navigationTimeoutMs);
      if (closeTimeoutMs !== undefined) limitClose(page, closeTimeoutMs);
    },
    () => Promise.all([...active].map(flush => flush())),
  );
  if (closeTimeoutMs !== undefined) {
    limitClose(browser, closeTimeoutMs, () => {
      try {
        browser.process?.()?.kill('SIGKILL');
      } catch (error) {
        if (
          typeof error !== 'object' ||
          error === null ||
          !('code' in error) ||
          (error.code !== 'ESRCH' && error.code !== 'EPERM')
        )
          throw error;
      }
    });
  }
}

// With --single-process, pages share a V8 isolate: stopping coverage on one drains it for all.
const SILENT_MAC_FLAGS = ['--disable-crash-reporter', '--disable-breakpad'];

/**
 * @param {Parameters<Puppeteer['launch']>} args
 * @returns {Parameters<Puppeteer['launch']>}
 */
function normalizeLaunchArgs(args) {
  if (process.platform !== 'darwin') return args;
  const [options = {}, ...rest] = args;
  const flags = [...(options.args ?? [])];
  for (const flag of SILENT_MAC_FLAGS) {
    if (!flags.includes(flag)) flags.push(flag);
  }
  return [
    {
      ...options,
      headless: 'shell',
      pipe: true,
      args: flags,
    },
    ...rest,
  ];
}

/**
 * @param {Browser} browser
 */
async function configurePerturbation(browser) {
  const latencyMs =
    positiveTimeout(process.env['BEHAVIOR_PERTURB_LATENCY_MS']) ?? 0;
  const staggerMs =
    positiveTimeout(process.env['BEHAVIOR_PERTURB_STAGGER_MS']) ?? 0;
  const cpuRate = Number(process.env['BEHAVIOR_PERTURB_CPU_RATE']);
  if (latencyMs === 0 && staggerMs === 0 && !(cpuRate > 1)) return;
  /** @type {unknown} */
  let failure;
  await instrumentPages(
    browser,
    async page => {
      const session = await page.createCDPSession();
      if (cpuRate > 1)
        await session.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
      if (latencyMs === 0 && staggerMs === 0) return;
      let seq = 0;
      session.on('Fetch.requestPaused', async ({ requestId, resourceType }) => {
        try {
          if (['XHR', 'Fetch', 'Script'].includes(resourceType)) {
            const ms = latencyMs + (seq++ % 6) * staggerMs;
            await new Promise(resolve => setTimeout(resolve, ms).unref());
          }
          await session.send('Fetch.continueRequest', { requestId });
        } catch (error) {
          if (
            !page.isClosed() &&
            !isTargetClosed(error) &&
            !/Target closed|Session closed|Connection closed/i.test(
              errorMessage(error),
            )
          )
            failure ??= error;
        }
      });
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    },
    () => {
      if (failure !== undefined) throw failure;
    },
  );
}

/**
 * @param {['launch', Parameters<Puppeteer['launch']>] | ['connect', Parameters<Puppeteer['connect']>]} request
 */
async function instrument(...request) {
  const [method, args] = request;
  const browser =
    method === 'launch'
      ? await puppeteer.launch(...normalizeLaunchArgs(args))
      : await puppeteer.connect(...args);
  try {
    const marker = process.env['BEHAVIOR_BROWSER_USED_FILE'];
    if (marker !== undefined && marker !== '') writeFileSync(marker, '1');
    await configurePerturbation(browser);
    const file = process.env['BEHAVIOR_SAFETY_FILE'];
    if (file !== undefined && file !== '')
      await instrumentPages(browser, page => observe(page, file));
    const dir = process.env['BEHAVIOR_BROWSER_COVERAGE_DIR'];
    if (dir !== undefined && dir !== '')
      await captureBrowserCoverage(browser, dir);
    else await configureMutationPages(browser);
    return browser;
  } catch (error) {
    try {
      await (method === 'connect' ? browser.disconnect() : browser.close());
    } catch {
      // Preserve the original instrumentation failure.
    }
    throw error;
  }
}

/** @satisfies {Pick<Puppeteer, 'launch' | 'connect'>} */
const wrapped = {
  ...puppeteer,
  launch: (...args) => instrument('launch', args),
  connect: (...args) => instrument('connect', args),
};
module.exports = Object.assign(wrapped, { default: wrapped });
