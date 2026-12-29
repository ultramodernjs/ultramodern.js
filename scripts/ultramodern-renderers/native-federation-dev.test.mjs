import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateNativeDevRefreshObservations } from './native-federation-dev.mjs';

// Receipt-validation controls only. These fabricated observations never stand
// in for the real browser/compiler/SSR execution required by the release runner.
function observations() {
  /** @param {number} number */
  const digest = number => String(number).repeat(64);
  const document = {
    sentinel: 'document',
    timeOrigin: 1,
    location: 'http://host/',
    historyLength: 1,
    navigationCount: 1,
    routerPath: '/',
    routerKey: 'initial',
  };
  /** @type {import('./native-federation-dev.mjs').Lifecycle} */
  const lifecycle = {
    owners: 1,
    activations: 1,
    cleanups: 0,
    currentOwner: 1,
    effects: [{ id: 1, ownerId: 1, cleanups: 0 }],
  };
  /** @param {typeof lifecycle} before */
  const activate = (
    before,
    { newOwner = false, count = 1, unmount = false } = {},
  ) => {
    const next = structuredClone(before);
    for (let index = 0; index < count; index++) {
      if (next.currentOwner !== null) {
        const entry = next.effects.at(-1);
        assert(entry);
        entry.cleanups++;
        next.cleanups++;
      }
      if (newOwner) next.owners++;
      next.currentOwner = next.owners;
      next.effects.push({
        id: ++next.activations,
        ownerId: next.currentOwner,
        cleanups: 0,
      });
    }
    if (unmount) {
      const entry = next.effects.at(-1);
      assert(entry);
      entry.cleanups++;
      next.cleanups++;
      next.currentOwner = null;
    }
    return next;
  };
  const initialAfter = activate(lifecycle);
  /** @param {string} version @param {typeof lifecycle} [state] */
  const snapshot = (version, state = lifecycle) => ({
    version,
    remoteCount: 'Count 3',
    hostCount: 'Host count 2',
    label: 'relabelled',
    owner: 'host-owned',
    remoteRoots: 1,
    remoteFallbacks: 0,
    fallbackEverSeen: false,
    lifecycle: structuredClone(state),
  });
  /** @param {string} version @param {number} before @param {number} after @returns {import('./native-federation-dev.mjs').ServerResult} */
  const ssr = (version, before, after) => ({
    status: 200,
    expectedVersion: version,
    versions: [version],
    owners: ['host-owned'],
    fallbackCount: 0,
    shapes: [],
    publication: {
      previous: { revision: digest(before) },
      current: { revision: digest(after) },
    },
  });
  const data = {
    verdict: 'PASS',
    initialCompatibleUpdate: {
      before: structuredClone(lifecycle),
      after: initialAfter,
      remoteCountBefore: 'Count 2',
      remoteCountAfter: 'Count 2',
      documentBefore: document,
      documentAfter: structuredClone(document),
    },
    freshSSR: ssr('Remote native v2', 1, 2),
    componentAndDependencyRefresh: ssr('Remote native v3', 2, 3),
    burstRefresh: ssr('Remote native v5', 3, 4),
    burstStableRefresh: ssr('Remote native v5', 4, 4),
    recoveredSsr: ssr('Remote native v5', 4, 4),
    restartedRefresh: ssr('Remote native v5', 4, 4),
    reconnectedRefresh: ssr('Remote native v6', 4, 5),
    incompatibleRefresh: ssr('Remote native v6', 5, 6),
    burstStability: {
      clientCompilationHash: 'abcd1234',
      clientAssetsSha256: digest(8),
      serverRevision: digest(4),
      compilerDebounceMs: 100,
      stableMs: 500,
      samples: 5,
    },
    navigation: {
      away: {
        ...document,
        location: 'http://host/away',
        routerPath: '/away',
        routerKey: 'away',
        historyLength: 2,
      },
      back: { ...document, routerKey: 'back', historyLength: 3 },
    },
    resourceCleanup: {
      errorCount: 0,
      processGroups: [1, 2, 3].map(pid => ({ pid, alive: false })),
      registeredArtifactCount: 6,
      releasedArtifactCount: 6,
    },
  };
  let previousLifecycle = initialAfter;
  let previousVersion = 'Remote native v2';
  /** @param {string} version @param {number} count */
  const refresh = (version, count = 1) => {
    const nextLifecycle = activate(previousLifecycle, { count });
    const result = {
      before: snapshot(previousVersion, previousLifecycle),
      after: snapshot(version, nextLifecycle),
      document: structuredClone(document),
    };
    previousLifecycle = nextLifecycle;
    previousVersion = version;
    return result;
  };
  const componentAndDependencyRefresh = refresh('Remote native v3');
  const burstRefresh = refresh('Remote native v5', 2);
  const burstStableRefresh = refresh('Remote native v5', 0);
  const restartedRefresh = refresh('Remote native v5');
  const reconnectedRefresh = refresh('Remote native v6');
  const shapeAfter = snapshot('Remote native v6');
  shapeAfter.remoteCount = 'Count 0';
  shapeAfter.lifecycle = activate(previousLifecycle, { newOwner: true });
  const incompatibleUpdate = {
    before: snapshot('Remote native v6', previousLifecycle),
    after: shapeAfter,
    renderedShape: 'expanded',
    countAfterClick: 'Count 1',
    document: structuredClone(document),
  };
  data.incompatibleRefresh.shapes = ['expanded'];
  const incompatibleRefresh = {
    before: snapshot('Remote native v6', previousLifecycle),
    after: shapeAfter,
    document: structuredClone(document),
  };
  const incompatibleRemoval = ssr('Remote native v6', 6, 7);
  const removalBefore = structuredClone(shapeAfter);
  removalBefore.remoteCount = 'Count 1';
  const removalAfter = structuredClone(removalBefore);
  removalAfter.remoteCount = 'Count 0';
  removalAfter.lifecycle = activate(removalBefore.lifecycle, {
    newOwner: true,
  });
  const incompatibleRemovalUpdate = {
    before: removalBefore,
    after: removalAfter,
    renderedShape: null,
    countAfterClick: 'Count 1',
    document: structuredClone(document),
  };
  const removalRefresh = {
    before: removalBefore,
    after: removalAfter,
    document: structuredClone(document),
  };
  const beforeOutage = snapshot(
    'Remote native v5',
    burstStableRefresh.after.lifecycle,
  );
  const outageRecovery = {
    before: beforeOutage,
    restarted: structuredClone(restartedRefresh.after),
    server: {
      status: 200,
      hostDocuments: 1,
      fallbackCount: 1,
      staleRemoteCount: 0,
    },
    observedMs: 500,
    samples: [1, 2].map(() => ({
      observation: structuredClone(beforeOutage),
      document: structuredClone(document),
    })),
  };
  const removed = activate(removalAfter.lifecycle, { count: 0, unmount: true });
  const returned = activate(removed, { newOwner: true });
  const hmr = {
    removedLifecycle: removed,
    beforeFinalCleanup: returned,
    nativeCleanup: activate(returned, { count: 0, unmount: true }),
  };
  return {
    ...data,
    incompatibleUpdate,
    incompatibleRemovalUpdate,
    incompatibleRemoval,
    outageRecovery,
    hmr,
    refreshes: {
      componentAndDependencyRefresh,
      burstRefresh,
      burstStableRefresh,
      restartedRefresh,
      reconnectedRefresh,
      incompatibleRefresh,
      incompatibleRemoval: removalRefresh,
    },
  };
}

test('derives checks from complete raw observations', () => {
  assert.ok(
    Object.values(validateNativeDevRefreshObservations(observations())).every(
      value => value === true,
    ),
  );
});

/** @type {[string,(data:ReturnType<typeof observations>)=>void][]} */
const corruptions = [
  [
    'missing restarted graph observation',
    data => {
      assert(Reflect.deleteProperty(data.refreshes, 'restartedRefresh'));
    },
  ],
  [
    'restart observation detached from outage state',
    data => {
      data.refreshes.restartedRefresh.before.remoteCount = 'Count 0';
    },
  ],
  [
    'duplicate activation within the restarted graph',
    data => {
      const lifecycle = data.refreshes.restartedRefresh.after.lifecycle;
      const entry = lifecycle.effects.at(-1);
      assert(entry);
      entry.cleanups = 1;
      lifecycle.cleanups++;
      assert(lifecycle.currentOwner !== null);
      lifecycle.effects.push({
        id: ++lifecycle.activations,
        ownerId: lifecycle.currentOwner,
        cleanups: 0,
      });
    },
  ],
  [
    'declaration removal without cleanup',
    data => {
      data.incompatibleRemovalUpdate.after.lifecycle.cleanups--;
    },
  ],
  [
    'transient outage fallback',
    data => {
      const entry = data.outageRecovery.samples[0];
      assert(entry);
      entry.observation.fallbackEverSeen = true;
    },
  ],
  [
    'compatible counter reset',
    data => {
      data.refreshes.burstRefresh.after.remoteCount = 'Count 0';
    },
  ],
  [
    'compatible remount',
    data => {
      data.refreshes.componentAndDependencyRefresh.after.lifecycle.owners++;
    },
  ],
  [
    'incompatible update without a remount',
    data => {
      data.incompatibleUpdate.after.lifecycle.currentOwner =
        data.incompatibleUpdate.before.lifecycle.currentOwner;
    },
  ],
  [
    'late stale burst',
    data => {
      data.refreshes.burstStableRefresh.after.version = 'Remote native v4';
    },
  ],
  [
    'recovered server fallback',
    data => {
      data.recoveredSsr.fallbackCount = 1;
    },
  ],
  [
    'outage browser fallback',
    data => {
      const entry = data.outageRecovery.samples[0];
      assert(entry);
      entry.observation.remoteFallbacks = 1;
    },
  ],
  [
    'hidden in-app navigation',
    data => {
      data.refreshes.burstRefresh.document.historyLength++;
    },
  ],
  [
    'changed router owner key',
    data => {
      data.refreshes.burstRefresh.document.routerKey = 'foreign';
    },
  ],
  [
    'unchanged Node publication',
    data => {
      data.incompatibleRefresh.publication.current.revision =
        data.incompatibleRefresh.publication.previous.revision;
    },
  ],
  [
    'live process group',
    data => {
      const entry = data.resourceCleanup.processGroups[0];
      assert(entry);
      entry.alive = true;
    },
  ],
  [
    'remote removal before its passive cleanup',
    data => {
      data.hmr.removedLifecycle = structuredClone(
        data.incompatibleRemovalUpdate.after.lifecycle,
      );
    },
  ],
  [
    'remote removal with a hidden live closure',
    data => {
      data.hmr.removedLifecycle = structuredClone(
        data.incompatibleRemovalUpdate.after.lifecycle,
      );
      data.hmr.removedLifecycle.currentOwner = null;
    },
  ],
  [
    'an extra activation during remote removal',
    data => {
      const lifecycle = data.hmr.removedLifecycle;
      lifecycle.effects.push({
        id: ++lifecycle.activations,
        ownerId: lifecycle.owners,
        cleanups: 1,
      });
      lifecycle.cleanups++;
    },
  ],
  [
    'duplicate cleanup during remote removal',
    data => {
      const lifecycle = data.hmr.removedLifecycle;
      const entry = lifecycle.effects.at(-1);
      assert(entry);
      entry.cleanups++;
      lifecycle.cleanups++;
    },
  ],
  [
    'duplicate native cleanup',
    data => {
      const entry = data.hmr.nativeCleanup.effects[0];
      assert(entry);
      entry.cleanups = 2;
    },
  ],
];
for (const [name, corrupt] of corruptions)
  test(`rejects ${name} despite a PASS flag`, () => {
    const data = observations();
    corrupt(data);
    assert.throws(() => validateNativeDevRefreshObservations(data));
  });

test('source and published required-feature commands require native inputs before cohort validation', () => {
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(ownedTempDir, 'Run the CLI control through owned-temp-dir');
  const work = fs.mkdtempSync(
    path.join(ownedTempDir, 'native-dev-release-cli-'),
  );
  try {
    for (const mode of ['source', 'published']) {
      const commandRoot = path.join(work, mode);
      fs.mkdirSync(commandRoot);
      const args = [
        fileURLToPath(new URL('./release.mjs', import.meta.url)),
        '--cohort-dir',
        path.join(commandRoot, 'absent-cohort'),
        '--renderers',
        'solid,octane',
        '--with',
        '',
        '--work-dir',
        commandRoot,
        '--required-features',
        '--acceptance-receipt',
        path.join(commandRoot, 'acceptance.json'),
        '--feature-receipt',
        path.join(commandRoot, 'features.json'),
        '--run-identity',
        'workflow-cli-control',
      ];
      if (mode === 'published')
        args.push(
          '--acceptance-mode',
          'published',
          '--registry-url',
          'https://registry.npmjs.org/',
          '--source-feature-receipt',
          path.join(commandRoot, 'source-features.json'),
          '--source-acceptance-receipt',
          path.join(commandRoot, 'source-acceptance.json'),
        );
      const run = () =>
        spawnSync(process.execPath, args, {
          env: { ...process.env, OWNED_TEMP_DIR: commandRoot },
          encoding: 'utf8',
          timeout: 10_000,
        });
      const missingInputs = run();
      assert.equal(missingInputs.error, undefined);
      assert.equal(missingInputs.status, 1);
      assert.match(missingInputs.stderr, /needs --native-inputs/u);
      args.push(
        '--native-inputs',
        path.join(commandRoot, 'native-inputs.json'),
      );
      const child = run();
      assert.equal(child.error, undefined);
      assert.equal(child.status, 1);
      const output = `${child.stdout}\n${child.stderr}`;
      assert.match(
        output,
        /Release manifest is missing or is not a regular file/u,
      );
      assert.doesNotMatch(
        output,
        /requires authenticated native archive inputs|needs --native-inputs/u,
      );
    }
  } finally {
    fs.rmSync(work, { recursive: true });
  }
});
