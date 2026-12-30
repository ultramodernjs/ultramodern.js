import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createMicroVerticalReleaseEnvelope,
  type ReleaseEnvelope,
} from '@modern-js/app-tools-extensions/release-envelope';
import {
  deliveryUnit,
  type StaticMode,
  shellDeclaration,
  stageProofApp,
} from './workerd-proof-fixture';

const packageRoot = path.resolve(__dirname, '..');
const templatePath = path.join(
  packageRoot,
  'templates/workspace-scripts/proof-workerd-ssr.mjs',
);

type ProofPlan = {
  id: string;
  kind: 'shell' | 'vertical';
  apiOnly: boolean;
  ssrRoutes: string[];
  serverRenderedRoutes: string[];
  serverRenderedRemoteIds: string[];
  verticalRefs: string[];
};

type ProofModule = {
  planWorkerdSsrProof: (topology: unknown) => {
    plans: ProofPlan[];
  };
  resolveAppOutputRoot: (
    artifactRoot: string,
    appId: string,
    appPath: unknown,
  ) => string;
  validateWorkerdProofFixture: (fixture: unknown, apps: unknown[]) => unknown;
  expectedEnvelopeSurfaces: (
    kind: 'shell' | 'vertical',
    surfaceProfile?: string,
  ) => {
    apiBackend: 'required' | 'optional' | 'forbidden';
    backendFederation: boolean;
    uiClient: boolean;
  };
};

let planner: ProofModule;

async function loadPlanner() {
  planner = (await import(pathToFileURL(templatePath).href)) as ProofModule;
}

beforeAll(loadPlanner);

type TopologyShell = Record<string, unknown> & {
  cloudflare?: Record<string, unknown>;
};

const shell = (cloudflare: Record<string, unknown> = {}): TopologyShell => ({
  id: 'shell',
  kind: 'shell',
  path: 'apps/shell',
  verticalRefs: ['contacts', 'catalog'],
  cloudflare: { routes: { ssr: '/en' }, ...cloudflare },
});
const contacts = {
  id: 'contacts',
  kind: 'vertical',
  path: 'verticals/contacts',
  moduleFederation: { exposes: ['./Route', './Widget'] },
  cloudflare: {
    routes: { ssr: '/en/contacts' },
    distributedSsrProofRoutes: ['/en/contacts', '/en/contacts/new'],
  },
};
const catalog = {
  id: 'catalog',
  kind: 'vertical',
  path: 'verticals/catalog',
  moduleFederation: { exposes: ['./Route'] },
  cloudflare: { routes: { ssr: '/en' } },
};
const pricing = {
  id: 'pricing',
  kind: 'vertical',
  path: 'verticals/pricing',
  surfaceProfile: 'api-only',
  moduleFederation: { exposes: [] },
  cloudflare: { routes: { apiReadiness: '/pricing-api/readiness' } },
};
const topology = (shellApp: TopologyShell) => ({
  schemaVersion: 1,
  shell: shellApp,
  verticals: [contacts, catalog, pricing],
});
const planFor = (plans: ProofPlan[], id: string) => {
  const plan = plans.find(candidate => candidate.id === id);
  assert.ok(plan, id);
  return plan;
};

describe('workerd SSR proof topology planning', () => {
  test('reads every app route from cloudflare.routes.ssr instead of a hard-coded locale', () => {
    const { planWorkerdSsrProof } = planner;
    const { plans } = planWorkerdSsrProof(topology(shell()));

    assert.deepEqual(planFor(plans, 'shell').ssrRoutes, ['/en']);
    assert.deepEqual(planFor(plans, 'contacts').ssrRoutes, [
      '/en/contacts',
      '/en/contacts/new',
    ]);
    assert.deepEqual(planFor(plans, 'catalog').ssrRoutes, ['/en']);
    assert.deepEqual(planFor(plans, 'pricing').ssrRoutes, []);
    assert.equal(planFor(plans, 'pricing').apiOnly, true);
  });

  test('requires shell boundaries only for remotes that declare a distributed SSR expose', () => {
    const { planWorkerdSsrProof } = planner;
    const shellPlan = planFor(
      planWorkerdSsrProof(topology(shell())).plans,
      'shell',
    );

    // The shell composes on its SSR route by default; catalog only exposes
    // its page route, so it is proven on its own Worker instead.
    assert.deepEqual(shellPlan.serverRenderedRoutes, ['/en']);
    assert.deepEqual(shellPlan.serverRenderedRemoteIds, ['contacts']);
    assert.deepEqual(shellPlan.verticalRefs, ['contacts', 'catalog']);
  });

  test('declared distributed SSR routes replace the shell composition route', () => {
    const { planWorkerdSsrProof } = planner;
    const shellPlan = planFor(
      planWorkerdSsrProof(
        topology(shell({ distributedSsrProofRoutes: ['/en/home'] })),
      ).plans,
      'shell',
    );

    assert.deepEqual(shellPlan.serverRenderedRoutes, ['/en/home']);
    assert.deepEqual(shellPlan.ssrRoutes, ['/en/home', '/en']);
    // A malformed list must not read as the client-composed [] declaration.
    assert.throws(
      () =>
        planWorkerdSsrProof(
          topology(shell({ distributedSsrProofRoutes: ['en'] })),
        ),
      /shell cloudflare\.distributedSsrProofRoutes must list unique absolute routes/u,
    );
    assert.throws(
      () =>
        planWorkerdSsrProof(
          topology(shell({ distributedSsrProofRoutes: '/en/home' })),
        ),
      /shell cloudflare\.distributedSsrProofRoutes must list unique absolute routes/u,
    );
  });

  test('an empty distributed SSR route list declares a client-composed shell', () => {
    const { planWorkerdSsrProof } = planner;
    const shellPlan = planFor(
      planWorkerdSsrProof(topology(shell({ distributedSsrProofRoutes: [] })))
        .plans,
      'shell',
    );

    assert.deepEqual(shellPlan.serverRenderedRoutes, []);
    assert.deepEqual(shellPlan.serverRenderedRemoteIds, []);
    assert.deepEqual(shellPlan.ssrRoutes, ['/en']);
  });

  test('rejects UI apps without an SSR route and dangling vertical refs', () => {
    const { planWorkerdSsrProof } = planner;

    assert.throws(
      () =>
        planWorkerdSsrProof({
          ...topology(shell()),
          verticals: [{ ...catalog, cloudflare: {} }, contacts, pricing],
        }),
      /catalog declares no cloudflare\.routes\.ssr/u,
    );
    assert.throws(
      () =>
        planWorkerdSsrProof({
          ...topology(shell()),
          verticals: [
            {
              ...catalog,
              cloudflare: { distributedSsrProofRoutes: ['/en'] },
            },
            contacts,
            pricing,
          ],
        }),
      /catalog declares no cloudflare\.routes\.ssr/u,
    );
    assert.throws(
      () =>
        planWorkerdSsrProof(
          topology({ ...shell(), verticalRefs: ['contacts', 'missing'] }),
        ),
      /shell references missing MicroVertical missing/u,
    );
    assert.throws(
      () =>
        planWorkerdSsrProof(
          topology({ ...shell(), kind: 'vertical', verticalRefs: [] }),
        ),
      /Workerd SSR proof requires at least one shell/u,
    );
    assert.throws(
      () =>
        planWorkerdSsrProof({ schemaVersion: 1, shell: null, verticals: [] }),
      /Invalid topology\/reference-topology\.json/u,
    );
  });
});

const writeFile = (filePath: string, content: string) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
};

// The shell renders the contacts Widget boundary only when RENDER_BOUNDARY is
// set, composing it through its CONTACTS service binding like the framework.
const shellWorker = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/contacts-api')) {
      return env.CONTACTS.fetch(request);
    }
    // An explicit HTTPS mount: forward to the approved owner origin.
    if (url.pathname.startsWith('/mounted/')) {
      if (request.headers.get('x-proof-revision') !== (await env.COMPOSITION.get('active'))) {
        return new Response('stale composition revision', { status: 409 });
      }
      const owner = await fetch(new URL(url.pathname.slice('/mounted'.length), 'https://contacts.proof.test'), {
        method: request.method,
        redirect: 'manual',
      });
      return env.MOUNT_CONTENT_TYPE
        ? new Response(owner.body, { status: owner.status, headers: { 'content-type': env.MOUNT_CONTENT_TYPE } })
        : owner;
    }
    if (env.GREETING !== 'hello') {
      return new Response('wrangler vars were not bound', { status: 500 });
    }
    let boundary = '';
    if (env.RENDER_BOUNDARY === '1') {
      const fragment = await env.CONTACTS.fetch('https://contacts.invalid/en/_mf/fragment/widget', {
        headers: {
          'x-modern-js-fragment-request': '1',
          'x-modern-distributed-ssr-boundary-id': 'contacts-widget',
          'x-modern-distributed-ssr-expose': './Widget',
          'x-modern-distributed-ssr-props': encodeURIComponent('{}'),
          'x-modern-distributed-ssr-remote': 'contacts',
          'x-modern-distributed-ssr-source-url': url.href,
        },
      });
      boundary = '<section data-modern-distributed-ssr-boundary="contacts::./Widget" data-modern-distributed-ssr-status="ready" data-modern-distributed-ssr-build="b1" data-modern-distributed-ssr-digest="' + 'a'.repeat(64) + '">' + (await fragment.text()) + '</section>';
    }
    return new Response('<html><body data-greeting="' + env.GREETING + '">' + boundary + '</body></html>', {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  },
};
`;
const contactsWorker = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const active = env.COMPOSITION === undefined ? null : await env.COMPOSITION.get('active');
    if (env.REQUIRE_ACTIVE === '1' && active === null) {
      return Response.json(
        { type: 'urn:proof:composition-missing', title: 'Active composition is not seeded', status: 503, detail: 'x'.repeat(600) },
        { status: 503, headers: { 'content-type': 'application/problem+json' } },
      );
    }
    if (url.pathname === '/contacts-api/readiness') {
      return Response.json({ status: 'ready', active, secretConfigured: env.PROOF_SECRET === 'local', hyperdriveConnectionString: env.HYPERDRIVE?.connectionString === undefined ? null : typeof env.HYPERDRIVE.connectionString, marker: { appId: 'contacts', build: '${deliveryUnit('contacts').buildMarker}', version: '1.0.0' } });
    }
    if (url.pathname === '/en/_mf/fragment/widget') {
      return new Response('<div>widget</div>', { headers: { 'content-type': 'text/html' } });
    }
    if (url.pathname === '/en/contacts') {
      return new Response('<html><body>contacts</body></html>', { headers: { 'content-type': 'text/html' } });
    }
    return new Response('not found', { status: 404 });
  },
};
`;

async function createFixtureWorkspace(options: {
  renderBoundary: boolean;
  shellCloudflare?: Record<string, unknown>;
  shellWrangler?: Record<string, unknown>;
  contactsWrangler?: Record<string, unknown>;
  contactsDevVars?: string;
  staticModes?: StaticMode[];
  staticWorker?: string;
  headless?: boolean;
  /** Write built `.output/cloudflare` directories below this subdirectory of the root. */
  artifactDirectory?: string;
}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'um-workerd-ssr-proof-')),
  );
  const artifactRoot = path.join(root, options.artifactDirectory ?? '');
  const host = {
    id: 'shell',
    kind: 'shell',
    path: 'apps/shell',
    portEnv: 'SHELL_PORT',
    surfaceProfile: 'ui-only',
    deliveryUnit: deliveryUnit('shell'),
    verticalRefs: ['contacts'],
    cloudflare: { routes: { ssr: '/en' }, ...options.shellCloudflare },
  };
  const live = {
    ...contacts,
    surfaceProfile: 'full-stack',
    deliveryUnit: deliveryUnit('contacts'),
    api: { bff: { prefix: '/contacts-api' } },
    cloudflare: {
      routes: { ssr: '/en/contacts' },
      jsonSmokeChecks: [{ id: 'ready', route: '/contacts-api/readiness' }],
    },
  };
  const sites = (options.staticModes ?? []).map((mode, index) => {
    const id = `site-${index}`;
    return {
      id,
      kind: 'vertical',
      path: `verticals/${id}`,
      surfaceProfile: 'ui-only',
      deliveryUnit: deliveryUnit(id),
      ...(mode === 'assets-only'
        ? {}
        : {
            moduleFederation: { exposes: ['./Route'] },
            cloudflare: { routes: { ssr: '/en/story' } },
          }),
    };
  });
  const headless = {
    ...pricing,
    deliveryUnit: deliveryUnit('pricing'),
    api: { bff: { prefix: '/pricing-api' } },
    cloudflare: {
      jsonSmokeChecks: [{ id: 'ready', route: '/pricing-api/readiness' }],
    },
  };
  // Place assets before a live Worker: indexes in the Worker subset and
  // the topology are deliberately different.
  const declared = {
    schemaVersion: 1,
    shell: host,
    verticals: [
      ...sites,
      live,
      ...(options.headless === true ? [headless] : []),
    ],
  };
  const ports: Record<string, number> = {
    shell: 3020,
    contacts: 4102,
    pricing: 4103,
  };
  for (const [index, site] of sites.entries()) ports[site.id] = 4110 + index;
  try {
    writeFile(
      path.join(root, 'topology/reference-topology.json'),
      JSON.stringify(declared),
    );
    writeFile(
      path.join(root, 'topology/local-overlays/development.json'),
      JSON.stringify({ ports }),
    );
    writeFile(
      path.join(root, live.path, '.dev.vars'),
      `PROOF_SECRET=local\n${options.contactsDevVars ?? ''}`,
    );
    await stageProofApp(root, host, {
      artifactRoot,
      worker: shellWorker,
      wrangler: {
        services: [{ binding: 'CONTACTS', service: 'app-contacts' }],
        ...options.shellWrangler,
        vars: {
          GREETING: 'hello',
          RENDER_BOUNDARY: options.renderBoundary ? '1' : '0',
          ...(options.shellWrangler?.['vars'] as
            | Record<string, string>
            | undefined),
        },
      },
    });
    await stageProofApp(root, live, {
      artifactRoot,
      worker: contactsWorker,
      ...(options.contactsWrangler !== undefined
        ? { wrangler: options.contactsWrangler }
        : {}),
    });
    if (options.headless === true) {
      await stageProofApp(root, headless, {
        artifactRoot,
        worker: `export default { fetch() { return Response.json({ marker: { appId: 'pricing', build: '${headless.deliveryUnit.buildMarker}', version: '1.0.0' } }); } };`,
      });
    }
    for (const [index, site] of sites.entries()) {
      const staticMode = options.staticModes?.[index];
      assert.ok(staticMode);
      await stageProofApp(root, site, {
        artifactRoot,
        staticMode,
        ...(options.staticWorker !== undefined
          ? { worker: options.staticWorker }
          : {}),
      });
    }
    return root;
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function runProof(root: string, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [templatePath], {
    cwd: root,
    env: { ...process.env, ...env, ULTRAMODERN_WORKSPACE_ROOT: root },
    encoding: 'utf8',
  });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function readReport(root: string) {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        root,
        '.codex/reports/cloudflare-workerd-ssr/composition-proof.json',
      ),
      'utf8',
    ),
  );
}

describe('workerd SSR proof fixture execution', () => {
  test('proves a shell-rendered boundary and the vertical on its own Worker', async () => {
    const root = await createFixtureWorkspace({ renderBoundary: true });
    try {
      const { status, output } = runProof(root);
      assert.equal(status, 0, output);
      const report = readReport(root);
      assert.equal(report.schemaVersion, 3);
      assert.deepEqual(
        report.proofs.map((proof: { route: string }) => proof.route),
        ['/en'],
      );
      assert.equal(report.proofs[0].boundaries[0].key, 'contacts::./Widget');
      assert.equal(report.proofs[0].fragmentBindingRequests.length, 1);
      assert.deepEqual(
        report.verticalProofs.map(
          (proof: { appId: string; route: string }) =>
            `${proof.appId}:${proof.route}`,
        ),
        ['contacts:/en/contacts'],
      );
      assert.equal(report.apiProofs.length, 1);
      assert.equal(report.apiProofs[0].binding, 'CONTACTS');
      // The shell only answers once its wrangler vars are bound; the
      // vertical reports whether its .dev.vars secret reached the Worker.
      const body = JSON.parse(
        Buffer.from(report.apiProofs[0].direct.bodyBase64, 'base64').toString(
          'utf8',
        ),
      );
      assert.equal(body.secretConfigured, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test(
    'keeps proving a deployed shell after the workspace moves on, but not as another unit',
    () =>
      createFixtureWorkspace({ renderBoundary: true }).then(root => {
        try {
          const redeclare = shellDeclaration(root);
          // Another unit's commit changes what this checkout would build next.
          redeclare({
            sourceRevision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            buildMarker: deliveryUnit('next').buildMarker,
          });
          const later = runProof(root);
          assert.equal(later.status, 0, later.output);
          for (const changes of [
            { unitId: 'test/other' },
            { version: '2.0.0' },
          ]) {
            redeclare({ ...deliveryUnit('shell'), ...changes });
            const other = runProof(root);
            assert.notEqual(other.status, 0);
            assert.match(
              other.output,
              /shell executed envelope unit identity is invalid/u,
            );
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }),
    60_000,
  );

  test('binds a Worker Hyperdrive to its local PostgreSQL as Wrangler does', async () => {
    const root = await createFixtureWorkspace({
      renderBoundary: true,
      contactsWrangler: {
        hyperdrive: [{ binding: 'HYPERDRIVE', id: '0'.repeat(32) }],
      },
    });
    try {
      const { status, output } = runProof(root, {
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE:
          'postgresql://proof:proof@127.0.0.1:5432/proof',
      });
      assert.equal(status, 0, output);
      const body = JSON.parse(
        Buffer.from(
          readReport(root).apiProofs[0].direct.bodyBase64,
          'base64',
        ).toString('utf8'),
      );
      assert.equal(body.hyperdriveConnectionString, 'string');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("reads a Hyperdrive local connection string from the app's .dev.vars", async () => {
    const root = await createFixtureWorkspace({
      renderBoundary: true,
      contactsWrangler: {
        hyperdrive: [{ binding: 'HYPERDRIVE', id: '0'.repeat(32) }],
      },
      contactsDevVars:
        'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgresql://proof:proof@127.0.0.1:5432/proof\n',
    });
    try {
      const { status, output } = runProof(root, {
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: '',
      });
      assert.equal(status, 0, output);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('names the missing local connection string of a Hyperdrive binding', async () => {
    const root = await createFixtureWorkspace({
      renderBoundary: true,
      contactsWrangler: {
        hyperdrive: [{ binding: 'HYPERDRIVE', id: '0'.repeat(32) }],
      },
    });
    try {
      const { status, output } = runProof(root, {
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: '',
      });
      assert.equal(status, 1, output);
      assert.match(
        output,
        /contacts Hyperdrive binding HYPERDRIVE needs a local PostgreSQL connection string; set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE/u,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('keeps requiring server-rendered boundaries on the default shell SSR route', async () => {
    const root = await createFixtureWorkspace({ renderBoundary: false });
    try {
      const { status, output } = runProof(root);
      assert.equal(status, 1, output);
      assert.match(
        output,
        /shell rendered no distributed SSR boundaries for \/en/u,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('rejects server-rendered boundaries from a client-composed shell', async () => {
    const root = await createFixtureWorkspace({
      renderBoundary: true,
      shellCloudflare: { distributedSsrProofRoutes: [] },
    });
    try {
      const { status, output } = runProof(root);
      assert.equal(status, 1, output);
      assert.match(
        output,
        /shell declares client composition but rendered distributed SSR boundaries for \/en/u,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('proves a client-composed shell through each vertical Worker', async () => {
    const root = await createFixtureWorkspace({
      renderBoundary: false,
      shellCloudflare: { distributedSsrProofRoutes: [] },
    });
    try {
      const { status, output } = runProof(root);
      assert.equal(status, 0, output);
      const report = readReport(root);
      assert.deepEqual(report.proofs[0].boundaries, []);
      assert.equal(report.verticalProofs.length, 1);
      assert.equal(report.verticalProofs[0].status, 200);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('workerd mixed static and live delivery', () => {
  test(
    'proves every staged document in both modes alongside live SSR, composition and API Workers',
    () =>
      createFixtureWorkspace({
        renderBoundary: true,
        headless: true,
        staticModes: ['assets-only', 'worker'],
        artifactDirectory: 'artifacts',
      }).then(root => {
        try {
          const artifactRoot = path.join(root, 'artifacts');
          const { status, output } = runProof(root, {
            ULTRAMODERN_WORKERD_ARTIFACT_ROOT: artifactRoot,
          });
          assert.equal(status, 0, output);
          const report = readReport(root);
          assert.deepEqual(
            report.executions.map(({ appId }: { appId: string }) => appId),
            ['shell', 'site-1', 'contacts', 'pricing'],
          );
          assert.deepEqual(
            report.executions[1].modules.map(
              ({ logicalPath }: { logicalPath: string }) => logicalPath,
            ),
            ['server/index.mjs'],
          );
          assert.equal(
            report.proofs[0].fragmentBindingRequests[0].service,
            'app-contacts',
          );
          assert.deepEqual(
            report.verticalProofs.map(({ appId }: { appId: string }) => appId),
            ['contacts'],
          );
          assert.equal(report.apiProofs[0].binding, 'CONTACTS');
          assert.equal(report.apiProofs[1].directTarget.appId, 'pricing');
          assert.equal(
            report.apiProofs[1].direct.releaseMarker.build,
            deliveryUnit('pricing').buildMarker,
          );
          assert.equal(report.staticProofs.length, 2);
          for (const [index, mode] of ['assets-only', 'worker'].entries()) {
            const proof = report.staticProofs[index];
            const id = `site-${index}`;
            const directory = `verticals/${id}/.output/cloudflare`;
            const envelopePath = `${directory}/release/microvertical-release-envelope.json`;
            const envelope = JSON.parse(
              fs.readFileSync(path.join(artifactRoot, envelopePath), 'utf8'),
            );
            assert.equal(proof.appId, id);
            assert.equal(proof.mode, mode);
            assert.equal(proof.envelopePath, envelopePath);
            assert.equal(proof.envelopeDigest, envelope.envelopeDigest);
            assert.deepEqual(proof.identity, envelope.identity);
            assert.equal(envelope.schemaVersion, 6);
            assert.deepEqual(envelope.surfaces.ssr, []);
            assert.equal(
              envelope.surfaces.staticDocuments.producer,
              mode === 'worker',
            );
            assert.equal(
              fs.existsSync(
                path.join(artifactRoot, directory, 'server/index.mjs'),
              ),
              mode === 'worker',
            );
            assert.deepEqual(
              proof.documents,
              [
                ['/', 'html/main/index.html', 'public/index.html'],
                [
                  '/en/story',
                  'edition/post.html',
                  'public/en/story/index.html',
                ],
              ].map(([urlPath, entryPath, assetPath]) => {
                const bytes = Buffer.from(
                  `<html><body>${id} — ${urlPath}</body></html>`,
                );
                return {
                  urlPath,
                  entryPath,
                  entryName: 'main',
                  hydrate: false,
                  logicalPath:
                    mode === 'worker' ? `public/${entryPath}` : assetPath,
                  byteLength: bytes.byteLength,
                  sha256: createHash('sha256').update(bytes).digest('hex'),
                  status: 200,
                };
              }),
            );
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }),
    60_000,
  );

  test('valid digests do not let an assets site gain a main or either type of Worker lose it', () =>
    createFixtureWorkspace({
      renderBoundary: true,
      staticModes: ['assets-only', 'worker'],
    }).then(root =>
      Array.fromAsync(['site-0', 'site-1', 'contacts'], id => {
        const artifactRoot = path.join(
          root,
          'verticals',
          id,
          '.output/cloudflare',
        );
        const configPath = path.join(artifactRoot, 'wrangler.json');
        const envelopePath = path.join(
          artifactRoot,
          'release/microvertical-release-envelope.json',
        );
        const configBytes = fs.readFileSync(configPath, 'utf8');
        const envelopeBytes = fs.readFileSync(envelopePath, 'utf8');
        const config = JSON.parse(configBytes);
        const envelope: ReleaseEnvelope = JSON.parse(envelopeBytes);
        if (id === 'site-0') config.main = 'server/index.mjs';
        else delete config.main;
        writeFile(configPath, JSON.stringify(config));
        // Seal the malformed config with the generic v6 API: only staged
        // classification can catch its conflict with the deployment mode.
        return createMicroVerticalReleaseEnvelope({
          ...envelope,
          artifactRoot,
          artifacts: envelope.artifacts.map(({ logicalPath, runtime }) => ({
            logicalPath,
            runtime,
          })),
        }).then(altered => {
          writeFile(envelopePath, JSON.stringify(altered));
          const { status, output } = runProof(root);
          assert.equal(status, 1, output);
          assert.match(
            output,
            id === 'site-0'
              ? /main is not supported.*assets-only/u
              : /main must be server\/index.mjs/u,
          );
          writeFile(configPath, configBytes);
          writeFile(envelopePath, envelopeBytes);
        });
      })
        .then(() => undefined)
        .finally(() => {
          fs.rmSync(root, { recursive: true, force: true });
        }),
    ));

  test('rejects missing private evidence, deleted and substituted HTML, and missing live SSR code in a mixed workspace', () =>
    createFixtureWorkspace({
      renderBoundary: true,
      staticModes: ['assets-only', 'worker'],
    }).then(root => {
      try {
        for (const [id, file] of [
          ['site-0', 'server/route.json'],
          ['site-1', 'server/routes-manifest.json'],
          ['site-0', 'public/en/story/index.html'],
          ['site-1', 'public/edition/post.html'],
          ['contacts', 'worker/main.mjs'],
        ] as const) {
          const target = path.join(
            root,
            'verticals',
            id,
            '.output/cloudflare',
            file,
          );
          const original = fs.readFileSync(target, 'utf8');
          if (file === 'public/edition/post.html')
            writeFile(target, '<html>wrong page</html>');
          else fs.unlinkSync(target);
          const { status, output } = runProof(root);
          assert.equal(status, 1, output);
          assert.ok(output.includes(`Artifact "${file}"`), output);
          assert.match(output, /does not exist|digest does not match/u);
          writeFile(target, original);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }));

  test(
    'rejects a sealed static-dispatch Worker that serves the wrong HTML with HTTP 200',
    () =>
      createFixtureWorkspace({
        renderBoundary: true,
        staticModes: ['worker'],
        staticWorker: `export default { fetch() { return new Response('<html>fallback</html>', { headers: { 'content-type': 'text/html' } }); } };`,
      }).then(root => {
        try {
          const { status, output } = runProof(root);
          assert.equal(status, 1, output);
          assert.match(
            output,
            /site-0 worker response for \/ does not match public\/html\/main\/index.html \(HTTP 200\)/u,
          );
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }),
    60_000,
  );

  test('rejects a static producer named as a server-rendered remote', () =>
    createFixtureWorkspace({
      renderBoundary: true,
      staticModes: ['worker'],
    }).then(root => {
      try {
        const file = path.join(root, 'topology/reference-topology.json');
        const declared = JSON.parse(fs.readFileSync(file, 'utf8'));
        declared.shell.verticalRefs.push('site-0');
        declared.verticals[0].moduleFederation.exposes.push('./Widget');
        writeFile(file, JSON.stringify(declared));
        const { status, output } = runProof(root);
        assert.equal(status, 1, output);
        assert.match(
          output,
          /shell cannot compose static MicroVertical site-0 through distributed SSR/u,
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }));
});

describe('workerd SSR proof artifact root', () => {
  test('keeps topology paths inside the selected artifact root', () => {
    const { resolveAppOutputRoot } = planner;
    const root = path.resolve('/proof/artifacts');

    assert.equal(
      resolveAppOutputRoot(root, 'shell', 'apps/shell'),
      path.join(root, 'apps/shell/.output/cloudflare'),
    );
    for (const appPath of [
      '../shell',
      'apps/../../shell',
      '/apps/shell',
      path.resolve('/elsewhere/shell'),
      '.',
      './',
    ]) {
      assert.throws(
        () => resolveAppOutputRoot(root, 'shell', appPath),
        /shell topology path .* escapes the selected artifact root/u,
        appPath,
      );
    }
    assert.throws(
      () => resolveAppOutputRoot(root, 'shell', ''),
      /shell topology path is missing/u,
    );
  });

  test('proves built outputs from ULTRAMODERN_WORKERD_ARTIFACT_ROOT', async () => {
    const root = await createFixtureWorkspace({
      renderBoundary: true,
      artifactDirectory: 'downloaded-artifacts',
    });
    try {
      const missing = runProof(root);
      assert.equal(missing.status, 1, missing.output);
      assert.match(missing.output, /shell Cloudflare output is missing/u);

      const { status, output } = runProof(root, {
        ULTRAMODERN_WORKERD_ARTIFACT_ROOT: path.join(
          root,
          'downloaded-artifacts',
        ),
      });
      assert.equal(status, 0, output);
      const report = readReport(root);
      assert.deepEqual(
        report.executions.map(
          (execution: { modulesRoot: string }) => execution.modulesRoot,
        ),
        [
          'apps/shell/.output/cloudflare',
          'verticals/contacts/.output/cloudflare',
        ],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

const proofApps = [
  {
    id: 'shell',
    kind: 'shell',
    mode: 'worker',
    hasApiSurface: false,
    wrangler: {
      kv_namespaces: [{ binding: 'COMPOSITION', id: 'composition' }],
    },
  },
  {
    id: 'contacts',
    kind: 'vertical',
    mode: 'worker',
    hasApiSurface: true,
    wrangler: {
      kv_namespaces: [{ binding: 'COMPOSITION', id: 'composition' }],
    },
  },
];
const proofFixture = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  kvSeeds: [
    {
      appId: 'shell',
      binding: 'COMPOSITION',
      entries: [{ key: 'active', value: 'r1' }],
    },
    {
      appId: 'contacts',
      binding: 'COMPOSITION',
      entries: [{ key: 'active', value: 'r1' }],
    },
  ],
  ownerTargets: [
    { appId: 'contacts', baseUrl: 'https://contacts.proof.test/' },
  ],
  shellApiTargets: [
    {
      shellId: 'shell',
      appId: 'contacts',
      routePrefix: '/mounted',
      headers: { 'x-proof-revision': 'r1' },
    },
  ],
  ...overrides,
});

describe('workerd SSR proof fixture validation', () => {
  test('accepts declared KV seeds, HTTPS owners and Shell API mounts', () => {
    const { validateWorkerdProofFixture } = planner;
    const fixture = proofFixture();
    assert.equal(validateWorkerdProofFixture(fixture, proofApps), fixture);
  });

  test('rejects fixture data the executed Workers do not declare', () => {
    const { validateWorkerdProofFixture } = planner;
    const rejects = (fixture: unknown, message: RegExp) =>
      assert.throws(
        () => validateWorkerdProofFixture(fixture, proofApps),
        message,
      );
    const kvMessage =
      /KV seed must name an executed Worker's declared kv_namespaces binding/u;
    const ownerMessage =
      /owner targets must be unique executed MicroVerticals at canonical HTTPS origins/u;
    const mountMessage =
      /Shell API targets must name one approved owner, an explicit mount and string headers/u;
    const owner = (baseUrl: string, appId = 'contacts') => ({
      ownerTargets: [{ appId, baseUrl }],
    });
    const mount = (target: Record<string, unknown>) => ({
      shellApiTargets: [
        {
          shellId: 'shell',
          appId: 'contacts',
          routePrefix: '/mounted',
          headers: {},
          ...target,
        },
      ],
    });

    rejects(
      { ...proofFixture(), schemaVersion: 2 },
      /Invalid Workerd proof fixture/u,
    );
    rejects(
      { schemaVersion: 1, kvSeeds: [] },
      /Invalid Workerd proof fixture/u,
    );
    rejects(
      proofFixture({
        kvSeeds: [{ appId: 'shell', binding: 'MISSING', entries: [] }],
      }),
      kvMessage,
    );
    rejects(
      proofFixture({
        kvSeeds: [{ appId: 'pricing', binding: 'COMPOSITION', entries: [] }],
      }),
      kvMessage,
    );
    rejects(
      proofFixture({
        kvSeeds: [
          {
            appId: 'shell',
            binding: 'COMPOSITION',
            entries: [{ key: 'active', value: 1 }],
          },
        ],
      }),
      /unique string keys with string values/u,
    );
    rejects(
      proofFixture({
        kvSeeds: [
          {
            appId: 'shell',
            binding: 'COMPOSITION',
            entries: [{ key: 'active', value: 'r1' }],
          },
          {
            appId: 'contacts',
            binding: 'COMPOSITION',
            entries: [{ key: 'active', value: 'r2' }],
          },
        ],
      }),
      /must not conflict in a shared namespace/u,
    );
    for (const baseUrl of [
      'http://contacts.proof.test/',
      'https://contacts.proof.test',
      'https://contacts.proof.test/api/',
      'https://user@contacts.proof.test/',
      'https://contacts.proof.test/?x=1',
      'not a url',
    ]) {
      rejects(proofFixture(owner(baseUrl)), ownerMessage);
    }
    rejects(
      proofFixture(owner('https://shell.proof.test/', 'shell')),
      ownerMessage,
    );
    rejects(
      proofFixture({
        ownerTargets: [
          { appId: 'contacts', baseUrl: 'https://contacts.proof.test/' },
          { appId: 'contacts', baseUrl: 'https://other.proof.test/' },
        ],
      }),
      ownerMessage,
    );
    rejects(proofFixture({ ownerTargets: [] }), mountMessage);
    for (const routePrefix of [
      'mounted',
      '/mounted/',
      '/mounted/../admin',
      '/mounted/%2fadmin',
      '/mounted?x=1',
      '/mounted\\admin',
    ]) {
      rejects(proofFixture(mount({ routePrefix })), mountMessage);
    }
    rejects(proofFixture(mount({ shellId: 'contacts' })), mountMessage);
    rejects(proofFixture(mount({ headers: { 'x-a': 1 } })), mountMessage);
    rejects(
      proofFixture(mount({ headers: { 'x-a': 'one\r\nx-b: two' } })),
      mountMessage,
    );
    rejects(
      proofFixture(mount({ headers: { 'bad header': 'x' } })),
      mountMessage,
    );
    rejects(proofFixture(mount({ headers: ['x'] })), mountMessage);
  });
});

describe('workerd SSR proof fixture placement', () => {
  const compositionNamespace = {
    kv_namespaces: [{ binding: 'COMPOSITION', id: 'composition' }],
  };
  const createPlacedWorkspace = (shellVars: Record<string, string> = {}) =>
    createFixtureWorkspace({
      renderBoundary: true,
      shellWrangler: { ...compositionNamespace, vars: shellVars },
      contactsWrangler: {
        ...compositionNamespace,
        vars: { REQUIRE_ACTIVE: '1' },
      },
    });
  const runPlacedProof = (
    root: string,
    fixture: Record<string, unknown> = proofFixture(),
  ) => {
    const fixturePath = path.join(root, 'workerd-proof-fixture.json');
    writeFile(fixturePath, JSON.stringify(fixture));
    return runProof(root, { ULTRAMODERN_WORKERD_PROOF_FIXTURE: fixturePath });
  };

  test('seeds KV and proves the Shell API through its approved HTTPS owner', async () => {
    const root = await createPlacedWorkspace();
    try {
      const { status, output } = runPlacedProof(root);
      assert.equal(status, 0, output);
      const report = readReport(root);
      const [apiProof] = report.apiProofs;
      assert.equal(report.apiProofs.length, 1);
      assert.equal(apiProof.shellRoute, '/mounted/contacts-api/readiness');
      assert.equal(
        apiProof.httpsTarget.baseUrl,
        'https://contacts.proof.test/',
      );
      assert.equal(apiProof.binding, undefined);
      assert.equal(apiProof.throughShell.sha256, apiProof.direct.sha256);
      assert.equal(
        apiProof.throughShell.contentType,
        apiProof.direct.contentType,
      );
      assert.deepEqual(
        apiProof.outboundRequests.map((request: Record<string, unknown>) => ({
          callerId: request['callerId'],
          method: request['method'],
          targetAppId: request['targetAppId'],
          url: request['url'],
        })),
        [
          {
            callerId: 'shell',
            method: 'GET',
            targetAppId: 'contacts',
            url: 'https://contacts.proof.test/contacts-api/readiness',
          },
        ],
      );
      const body = JSON.parse(
        Buffer.from(apiProof.direct.bodyBase64, 'base64').toString('utf8'),
      );
      assert.equal(body.active, 'r1');
      // The vertical's own runtime receives the seeds as well.
      assert.equal(report.verticalProofs[0].status, 200);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('summarizes an unseeded owner problem response', async () => {
    const root = await createPlacedWorkspace();
    try {
      const { status, output } = runPlacedProof(
        root,
        proofFixture({ kvSeeds: [] }),
      );
      assert.equal(status, 1, output);
      assert.match(output, /contacts direct API response returned HTTP 503/u);
      assert.match(output, /"contentType":"application\/problem\+json"/u);
      assert.match(output, /"title":"Active composition is not seeded"/u);
      assert.match(output, /"type":"urn:proof:composition-missing"/u);
      assert.ok(!output.includes('x'.repeat(256)), output);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('keeps every origin but the approved owners disabled', async () => {
    const root = await createPlacedWorkspace();
    try {
      const { status, output } = runPlacedProof(
        root,
        proofFixture({
          ownerTargets: [
            { appId: 'contacts', baseUrl: 'https://elsewhere.proof.test/' },
          ],
        }),
      );
      assert.equal(status, 1, output);
      assert.match(
        output,
        /contacts through-shell API response returned HTTP 502/u,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('requires the shell to return the owner content type', async () => {
    const root = await createPlacedWorkspace({
      MOUNT_CONTENT_TYPE: 'text/plain',
    });
    try {
      const { status, output } = runPlacedProof(root);
      assert.equal(status, 1, output);
      assert.match(
        output,
        /contacts direct and through-shell API responses differ/u,
      );
      assert.match(output, /"contentType":"text\/plain"/u);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('workerd SSR proof envelope surfaces', () => {
  it('lets a Shell that is not ui-only own an API backend, never backend federation', () => {
    const { expectedEnvelopeSurfaces } = planner;
    expect(expectedEnvelopeSurfaces('shell', undefined)).toEqual({
      apiBackend: 'optional',
      backendFederation: false,
      uiClient: true,
    });
    expect(expectedEnvelopeSurfaces('shell', 'ui-only')).toEqual({
      apiBackend: 'forbidden',
      backendFederation: false,
      uiClient: true,
    });
  });

  it('expects MicroVertical surfaces from the declared profile', () => {
    const { expectedEnvelopeSurfaces } = planner;
    expect(expectedEnvelopeSurfaces('vertical', undefined)).toEqual({
      apiBackend: 'required',
      backendFederation: true,
      uiClient: true,
    });
    expect(expectedEnvelopeSurfaces('vertical', 'api-only')).toEqual({
      apiBackend: 'required',
      backendFederation: true,
      uiClient: false,
    });
    expect(expectedEnvelopeSurfaces('vertical', 'ui-only')).toEqual({
      apiBackend: 'forbidden',
      backendFederation: false,
      uiClient: true,
    });
  });
});
