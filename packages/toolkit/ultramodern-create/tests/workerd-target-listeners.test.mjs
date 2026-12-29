import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { test } from 'node:test';
import { fs, upath } from '@modern-js/utils';
import {
  convertV4MiniflareOptions,
  Miniflare,
  fetch as workerFetch,
} from 'miniflare';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;
const template = new URL(
  '../templates/workspace-scripts/proof-workerd-ssr.mjs',
  import.meta.url,
);
/**
 * @typedef {{targetUrls: Record<string, string>, stop(): Promise<void>, start(runtime: Miniflare | Record<string, never>, failures: Set<string>, configurations: typeof workers, seeds: typeof fixture): Promise<void>}} Targets
 * @type {{withWorkerdTargetServers: (apps: ReturnType<typeof appsFor>, run: (targets: Targets) => Promise<void>) => Promise<void>}}
 */
const { withWorkerdTargetServers: withTargets } = await import(template.href);

/**
 * @param {http.Server} server
 * @param {number} port
 * @returns {Promise<void>}
 */
const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
/** @param {http.Server} server */
const close = server => new Promise(resolve => server.close(resolve));
/** @param {http.Server} server */
const boundPort = server => {
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  return address.port;
};
/** @returns {Promise<[number, number]>} */
const unusedPorts = async () => {
  const shell = http.createServer();
  const vertical = http.createServer();
  const servers = [shell, vertical];
  try {
    await Promise.all(servers.map(server => listen(server, 0)));
    return [boundPort(shell), boundPort(vertical)];
  } finally {
    await Promise.all(servers.map(close));
  }
};
/** @param {number[]} ports */
const appsFor = ports =>
  ports.map((port, index) => ({
    id: `app${index}`,
    kind: index !== 0 ? 'vertical' : 'shell',
    mode: 'worker',
    port,
    wrangler: { name: `app${index}` },
  }));
/** @param {number[]} ports */
const assertReleased = async ports => {
  for (const port of ports) {
    const server = http.createServer();
    try {
      await listen(server, port);
    } finally {
      await close(server);
    }
  }
};
const fixture = { kvSeeds: [] };
const workers = [0, 1].map(index => ({
  name: `app${index}`,
  modules: true,
  compatibilityDate: '2026-10-12',
  script: `export default { fetch(request) { return new Response('app${index}:' + new URL(request.url).pathname); } };`,
}));

test('real Miniflare loopback cannot take a later frontend; same listeners dispatch and close', async () => {
  const ports = await unusedPorts();
  const apps = appsFor(ports);
  const originalListen = net.Server.prototype.listen;
  /** @type {net.Server | undefined} */
  let competingListener;
  /** @type {NodeJS.ErrnoException | undefined} */
  let collision;
  // Force the actual Miniflare loopback allocator to consider the later target.
  // A real bind, not a mocked EADDRINUSE. On rejection retain its normal port-0 allocation.
  net.Server.prototype.listen = function (...args) {
    if (
      competingListener === undefined &&
      args[0] === 0 &&
      typeof args[1] === 'string'
    ) {
      competingListener = this;
      assert.ok(
        this instanceof http.Server,
        'Miniflare uses a real HTTP loopback',
      );
      const { stack } = new Error();
      assert.ok(stack);
      assert.match(stack, /#startLoopbackServer/);
      // Model an ephemeral allocator selecting this candidate only if it is free.
      const probe = net.createServer();
      probe.once('error', error => {
        collision = error;
        Reflect.apply(originalListen, this, args);
      });
      Reflect.apply(originalListen, probe, [
        ports[1],
        args[1],
        () =>
          probe.close(() =>
            Reflect.apply(originalListen, this, [ports[1], args[1], args[2]]),
          ),
      ]);
      return this;
    }
    return Reflect.apply(originalListen, this, args);
  };
  /** @type {{runtime?: Miniflare}} */
  const allocation = {};
  try {
    await withTargets(apps, async targets => {
      for (const port of ports) {
        const response = await fetch(`http://127.0.0.1:${port}`);
        assert.equal(response.status, 503);
      }
      const runtime = new Miniflare(
        convertV4MiniflareOptions({ host: '127.0.0.1', workers }),
      );
      allocation.runtime = runtime;
      await runtime.ready;
      assert.ok(
        competingListener,
        'real Miniflare internal listener attempted allocation',
      );
      const failedServices = new Set();
      await targets.start(runtime, failedServices, workers, fixture);
      assert.deepEqual(
        targets.targetUrls,
        Object.fromEntries(
          apps.map(app => [app.id, `http://127.0.0.1:${app.port}`]),
        ),
      );
      assert.equal(
        collision?.code,
        'EADDRINUSE',
        'frontend owned port before Miniflare allocation',
      );
      for (const [index, port] of ports.entries()) {
        const response = await fetch(
          `http://127.0.0.1:${port}/actual-dispatch`,
        );
        assert.equal(response.status, 200);
        assert.equal(await response.text(), `app${index}:/actual-dispatch`);
      }
      const fault = await fetch(
        `http://127.0.0.1:${ports[0]}/_ultramodern-proof/service-binding-fault`,
        {
          method: 'POST',
          body: JSON.stringify({ appId: 'app1', failed: true }),
        },
      );
      assert.equal(fault.status, 200);
      assert.deepEqual(await fault.json(), { failed: true, service: 'app1' });
      assert.ok(failedServices.has('app1'));
      await targets.stop();
      await targets.stop();
    });
  } finally {
    net.Server.prototype.listen = originalListen;
    await allocation.runtime?.dispose();
  }
  await assertReleased(ports);
});

test('an assets-only target serves its own files and 404 without a user Worker or binding', () =>
  unusedPorts().then(ports => {
    const apps = appsFor(ports);
    const site = apps[1];
    assert.ok(site);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workerd-listeners-'));
    const outputRoot = path.join(root, '.output/cloudflare');
    const directory = path.join(outputRoot, 'public/en/story');
    Object.assign(site, {
      mode: 'assets-only',
      outputRoot,
      wrangler: {
        name: site.id,
        compatibility_date: '2026-06-02',
        assets: {
          directory: './public',
          html_handling: 'auto-trailing-slash',
          not_found_handling: 'none',
        },
      },
    });
    return Promise.try(() => {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'index.html'),
        '<h1>Isolated site</h1>',
      );
      return withTargets(apps, targets => {
        const shell = workers.slice(0, 1);
        const runtime = new Miniflare(
          convertV4MiniflareOptions({ host: '127.0.0.1', workers: shell }),
        );
        const failures = new Set();
        const url = targets.targetUrls[site.id];
        return targets
          .start(runtime, failures, shell, fixture)
          .then(() => workerFetch(`${url}/en/story/`))
          .then(response => {
            assert.equal(response.status, 200);
            return response.text();
          })
          .then(html => {
            assert.equal(html, '<h1>Isolated site</h1>');
            return workerFetch(`${url}/missing`);
          })
          .then(missing => {
            assert.equal(missing.status, 404);
            return missing.body?.cancel();
          })
          .then(() =>
            workerFetch(`${url}/_ultramodern-proof/service-binding-fault`, {
              method: 'POST',
              body: JSON.stringify({ appId: site.id, failed: true }),
            }),
          )
          .then(fault => {
            assert.equal(fault.status, 500);
            return fault.text();
          })
          .then(message => {
            assert.match(message, /Unknown service-binding fault target app1/u);
            assert.equal(failures.size, 0);
          })
          .finally(() => runtime.dispose());
      });
    })
      .finally(() => fs.rmSync(root, { recursive: true, force: true }))
      .then(() => assertReleased(ports));
  }));

test('occupied target fails without stealing it and releases earlier reservations', async () => {
  const ports = await unusedPorts();
  const foreign = http.createServer((_, response) => response.end('foreign'));
  await listen(foreign, ports[1]);
  try {
    await assert.rejects(
      withTargets(appsFor(ports), () =>
        assert.fail('runtime creation must not run'),
      ),
      { code: 'EADDRINUSE' },
    );
    assert.equal(
      await (await fetch(`http://127.0.0.1:${ports[1]}`)).text(),
      'foreign',
    );
    await assertReleased([ports[0]]);
  } finally {
    await close(foreign);
  }
});

test('early configuration/runtime failure releases every frontend without fake readiness', async () => {
  const ports = await unusedPorts();
  await assert.rejects(
    withTargets(appsFor(ports), async () => {
      const response = await fetch(`http://127.0.0.1:${ports[0]}`);
      assert.equal(response.status, 503);
      throw new Error('early configuration failure');
    }),
    /early configuration failure/,
  );
  await assertReleased(ports);
  await assert.rejects(
    withTargets(appsFor(ports), async targets => {
      await targets.start(
        {},
        new Set(),
        workers.map((worker, index) =>
          index === 1 ? { ...worker, script: 'invalid worker !' } : worker,
        ),
        fixture,
      );
      assert.fail('invalid runtime must not become ready');
    }),
    { code: 'ERR_RUNTIME_FAILURE' },
  );
  await assertReleased(ports);
});
