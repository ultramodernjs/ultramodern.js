import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistryProvenanceExpectation } from '../lib/prepare-bleedingdev-packages/provenance.mjs';
import {
  preflightRegistryPackages,
  validateRegistryCohort,
} from '../lib/prepare-bleedingdev-packages/registry.mjs';
import { pollRegistryPropagation } from '../lib/prepare-bleedingdev-packages/registry-propagation.mjs';
import {
  assertRegistryDistMatches,
  lookupRegistryDistTag,
  lookupRegistryPackageDist,
  lookupRegistryPackument,
  mapWithConcurrency,
  resolveRegistryPackageDist,
} from '../lib/prepare-bleedingdev-packages/registry-read.mjs';

const pkg = '@bleedingdev/modern-js-runtime';
const provenanceExpectation = createRegistryProvenanceExpectation(
  {
    source: {
      repository: 'ultramodernjs/ultramodern.js',
      commit: 'a'.repeat(40),
    },
  },
  {},
);

test('registry preflight cannot treat a rejected lookup as an absent tag or package', async () => {
  const version = '1.0.1';
  for (const phase of ['tag', 'package']) {
    await assert.rejects(
      preflightRegistryPackages(
        [{ targetName: pkg, version }],
        { tag: 'latest', dryRun: true, version },
        provenanceExpectation,
        {
          lookupRegistryDistTag: () =>
            phase === 'tag'
              ? Promise.reject(undefined)
              : Promise.resolve('1.0.0'),
          lookupRegistryPackageDist: () =>
            phase === 'package' ? Promise.reject('') : Promise.resolve(null),
        },
      ),
      /Registry publish preflight failed for 1\.0\.1/u,
    );
  }
});

test('a rejected verifier with a falsey reason still fails the published cohort', t => {
  const version = '1.0.1';
  const verifyRegistryDistTag = t.mock.fn(() =>
    assert.fail('unverified member'),
  );
  t.after(() => assert.strictEqual(verifyRegistryDistTag.mock.callCount(), 0));
  return assert.rejects(
    validateRegistryCohort(
      { packages: [{ targetName: pkg, version }], release: { version } },
      { tag: 'latest', provenanceExpectation },
      {
        verifyRegistryPackage: () => Promise.reject(null),
        verifyRegistryDistTag,
      },
    ),
    /Registry cohort validation failed for 1\.0\.1/u,
  );
});

test('a version published after 14 minutes is detected within 20 seconds', async () => {
  let elapsed = 0;
  const outcome = await pollRegistryPropagation(
    async () =>
      elapsed < 840_000
        ? { settled: false, detail: 'absent' }
        : { settled: true, value: '1.0.1' },
    {
      wait: async ms => {
        assert.ok(ms > 0 && ms <= (elapsed === 0 ? 2000 : 20_000));
        elapsed += ms;
      },
    },
  );
  assert.equal(outcome.settled, true);
  assert.equal(outcome.value, '1.0.1');
  assert.equal(outcome.firstDetail, 'absent');
  assert.ok(elapsed <= 860_000);
});

test('a settled probe ends propagation immediately', async () => {
  const outcome = await pollRegistryPropagation(
    async () => ({ settled: true, value: 'ready' }),
    { wait: () => assert.fail('unexpected delay after settlement') },
  );
  assert.equal(outcome.attempts, 1);
  assert.equal(outcome.value, 'ready');
});

test('a terminal propagation failure never waits or retries', async () => {
  let probes = 0;
  await assert.rejects(
    pollRegistryPropagation(
      async () => {
        probes += 1;
        throw new Error('integrity drift');
      },
      { wait: () => assert.fail('unexpected retry delay') },
    ),
    /integrity drift/u,
  );
  assert.equal(probes, 1);
});

test('exhausted propagation reports both the initial and final pending states', async () => {
  const outcome = await pollRegistryPropagation(
    /** @param {number} attempt */
    async attempt => ({
      detail: attempt === 1 ? 'version absent' : 'tag stale',
      settled: false,
    }),
    { delaysMs: [1], wait: async () => {} },
  );
  assert.deepEqual(outcome, {
    attempts: 2,
    detail: 'tag stale',
    firstDetail: 'version absent',
    settled: false,
  });
});

test('registry readers drain concurrent work before reporting the first input failure', async () => {
  /** @type {number[]} */
  const completed = [];
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  const pending = mapWithConcurrency(
    [0, 1, 2],
    2,
    /** @param {number} index */ async index => {
      if (index === 0) throw new Error('first package');
      if (index === 1) await gate.promise;
      completed.push(index);
    },
  );
  let settled = false;
  const rejected = assert.rejects(pending, /first package/).then(() => {
    settled = true;
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  gate.resolve();
  await rejected;
  assert.deepEqual(completed.sort(), [1, 2]);
});

test('only optional npm dist reads treat a missing version as absent', async () => {
  /** @param {string | Error} output */
  const read = (output, optional = false) =>
    resolveRegistryPackageDist(pkg, '1.0.0', {
      optional,
      run: async () => {
        if (output instanceof Error) throw output;
        return { stdout: output };
      },
    });
  const missing = new Error('E404 Not Found');
  assert.equal(await read(missing, true), null);
  await assert.rejects(read(missing), /uncertain/);
  await assert.rejects(
    read(new Error('E429 Too Many Requests'), true),
    /uncertain/,
  );
  await assert.rejects(read('[]', true), /invalid registry dist/);
  const dist = { shasum: 'exact', integrity: 'exact' };
  assert.deepEqual(await read(JSON.stringify(dist)), dist);
});

test('absent digests cannot certify two matching registry identities', () => {
  const item = { targetName: pkg, version: '1.0.0' };
  assert.throws(() => assertRegistryDistMatches(item, {}), /identity mismatch/);
  assert.throws(
    () =>
      assertRegistryDistMatches(
        { ...item, shasum: 'exact' },
        { shasum: 'exact' },
      ),
    /integrity expected/,
  );
});

test('preflight distinguishes missing packages from persistent throttling', async () => {
  for (const status of [404, 429]) {
    /** @type {number[]} */
    const delays = [];
    await assert.rejects(
      lookupRegistryPackument(pkg, {
        fetchImpl: async () => new Response(null, { status }),
        wait: /** @param {number} ms */ async ms => {
          delays.push(ms);
        },
      }),
      status === 404 ? /HTTP 404/ : /stayed throttled/,
    );
    assert.deepEqual(delays, status === 404 ? [] : [1000, 2000, 3000]);
  }
});

test('post-publish registry lookups read the origin, not a cached packument', async () => {
  const freshDist = { integrity: 'sha512-fresh', shasum: 'fresh' };
  const stale = {
    'dist-tags': { latest: '1.0.0' },
    versions: { '1.0.0': { dist: { integrity: 'old', shasum: 'old' } } },
  };
  const fresh = {
    'dist-tags': { latest: '1.0.1' },
    versions: { ...stale.versions, '1.0.1': { dist: freshDist } },
  };
  /** @type {typeof fetch} */
  const fetchImpl = async url => {
    const request = new URL(url instanceof Request ? url.url : url);
    assert.equal(request.origin, 'https://registry.npmjs.org');
    assert.equal(decodeURIComponent(request.pathname), `/${pkg}`);
    const data = request.searchParams.get('write') === 'true' ? fresh : stale;
    return Response.json(data);
  };
  assert.deepEqual(
    await lookupRegistryPackageDist(pkg, '1.0.1', { fetchImpl }),
    freshDist,
  );
  assert.equal(
    await lookupRegistryDistTag(pkg, 'latest', { fetchImpl }),
    '1.0.1',
  );
  const absent = { fetchImpl: async () => new Response(null, { status: 404 }) };
  assert.equal(await lookupRegistryPackageDist(pkg, '1.0.1', absent), null);
  assert.equal(await lookupRegistryDistTag(pkg, 'latest', absent), undefined);
  assert.equal(
    await lookupRegistryPackageDist(pkg, '9.9.9', { fetchImpl }),
    null,
    'an absent version of a present package is not published yet',
  );
});

test('registry reads retry a network reset that undici reports only on the cause', async () => {
  const dist = { integrity: 'sha512-fresh', shasum: 'fresh' };
  /** @type {number[]} */
  const delays = [];
  let reset = true;
  const found = await lookupRegistryPackageDist(
    '@bleedingdev/modern-js-runtime',
    '1.0.1',
    {
      fetchImpl: async () => {
        if (reset) {
          reset = false;
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('read ECONNRESET'), {
              code: 'ECONNRESET',
            }),
          });
        }
        return Response.json({
          'dist-tags': { latest: '1.0.1' },
          versions: { '1.0.1': { dist } },
        });
      },
      wait: async ms => {
        delays.push(ms);
      },
    },
  );
  assert.deepEqual(delays, [1000]);
  assert.deepEqual(found, dist);
});
