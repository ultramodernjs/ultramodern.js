import {
  DEFAULT_COMPATIBILITY_DATE,
  REQUIRED_COMPATIBILITY_FLAGS,
} from '../../src/cloudflare/constants';
import type { CloudflarePublicationMode } from '../../src/cloudflare/mode';
import { createWranglerConfig } from '../../src/cloudflare/wrangler-config';
import { assertWranglerMode } from '../../src/cloudflare/wrangler-policy';
import type { JsonValue } from '../../src/config';

const configFor = (
  mode: CloudflarePublicationMode,
  wrangler: Record<string, JsonValue>,
) => createWranglerConfig('/site', { deploy: { worker: { mode, wrangler } } });

const workerAssets = {
  directory: './public',
  binding: 'ASSETS',
  run_worker_first: true,
};
const staticAssets = {
  directory: './public',
  html_handling: 'auto-trailing-slash',
  not_found_handling: 'none',
};

it('keeps Worker dispatch when request SSR is off and honors explicit HTML handling', () => {
  const config = createWranglerConfig('/site', {
    deploy: { worker: { ssr: false } },
  });
  expect(config).toMatchObject({
    main: 'server/index.mjs',
    compatibility_flags: [...REQUIRED_COMPATIBILITY_FLAGS],
    assets: workerAssets,
  });
  expect(configFor('worker', {})).toEqual(config);
  expect(
    configFor('worker', {
      main: 'server/index.mjs',
      assets: { ...workerAssets, html_handling: 'none' },
      env: {
        staging: { assets: { html_handling: 'auto-trailing-slash' } },
        preview: { vars: { REGION: 'eu' } },
      },
    }),
  ).toMatchObject({
    assets: { ...workerAssets, html_handling: 'none' },
    env: {
      staging: {
        assets: { ...workerAssets, html_handling: 'auto-trailing-slash' },
      },
      preview: { vars: { REGION: 'eu' } },
    },
  });
});

it('emits only static assets and provider metadata for an explicit assets-only site', () => {
  expect(configFor('assets-only', {})).toEqual({
    $schema: 'node_modules/wrangler/config-schema.json',
    name: 'site',
    compatibility_date: DEFAULT_COMPATIBILITY_DATE,
    assets: staticAssets,
  });
});

it('preserves routing and builds complete environment assets for an explicit 404 policy', () => {
  const config = createWranglerConfig(
    '/site',
    {
      deploy: {
        worker: {
          name: 'docs',
          wrangler: {
            account_id: 'account',
            workers_dev: false,
            routes: [{ pattern: 'docs.example.com', custom_domain: true }],
            assets: { not_found_handling: '404-page' },
            env: {
              staging: { name: 'docs-staging', preview_urls: true },
              preview: { assets: { not_found_handling: 'none' } },
            },
          },
        },
      },
    },
    'assets-only',
  );
  expect(config).toMatchObject({
    name: 'docs',
    account_id: 'account',
    workers_dev: false,
    routes: [{ pattern: 'docs.example.com', custom_domain: true }],
    assets: { ...staticAssets, not_found_handling: '404-page' },
  });
  expect(config.env).toEqual({
    staging: { name: 'docs-staging', preview_urls: true },
    preview: { assets: staticAssets },
  });
});

const conflicts: [
  CloudflarePublicationMode,
  string,
  Record<string, JsonValue>,
][] = [
  ['worker', 'main', { main: 'custom.mjs' }],
  ['worker', 'assets.binding', { assets: { binding: 'STATIC' } }],
  ['worker', 'assets.directory', { assets: { directory: './other' } }],
  [
    'worker',
    'assets.run_worker_first',
    { assets: { run_worker_first: false } },
  ],
  [
    'worker',
    'assets.run_worker_first',
    { assets: { run_worker_first: ['/*'] } },
  ],
  ['assets-only', 'main', { main: 'server/index.mjs' }],
  ['assets-only', 'assets.directory', { assets: { directory: './other' } }],
  ['assets-only', 'assets.binding', { assets: { binding: 'ASSETS' } }],
  [
    'assets-only',
    'assets.run_worker_first',
    { assets: { run_worker_first: false } },
  ],
  [
    'assets-only',
    'assets.html_handling',
    { assets: { html_handling: 'none' } },
  ],
  [
    'assets-only',
    'assets.not_found_handling',
    { assets: { not_found_handling: 'single-page-application' } },
  ],
  [
    'assets-only',
    'compatibility_flags',
    { compatibility_flags: ['nodejs_compat'] },
  ],
  [
    'assets-only',
    'services',
    { services: [{ binding: 'API', service: 'api' }] },
  ],
  ['assets-only', 'd1_databases', { d1_databases: [{ binding: 'DB' }] }],
  ['assets-only', 'vpc_services', { vpc_services: [{ binding: 'PRIVATE' }] }],
  ['assets-only', 'vars', { vars: { FEATURE: 'enabled' } }],
  ['assets-only', 'unsafe', { unsafe: { bindings: [] } }],
  ['assets-only', 'assets', { assets: null }],
];

it.each(conflicts)(
  'rejects %s override of %s at the top level and in named environments: %j',
  (mode, field, override) => {
    expect(() => configFor(mode, override)).toThrow(
      `deploy.worker.wrangler.${field}`,
    );
    expect(() => configFor(mode, { env: { staging: override } })).toThrow(
      `deploy.worker.wrangler.env.staging.${field}`,
    );
  },
);

it('checks final output without repairing swapped modes, missing fields or partial environment assets', () => {
  const worker = { main: 'server/index.mjs', assets: workerAssets };
  const site = { assets: staticAssets };
  assertWranglerMode(worker, 'worker');
  assertWranglerMode(site, 'assets-only');
  expect(() => assertWranglerMode(worker, 'assets-only')).toThrow('main');
  expect(() => assertWranglerMode(site, 'worker')).toThrow('main');
  expect(() => assertWranglerMode({ assets: workerAssets }, 'worker')).toThrow(
    'main',
  );
  expect(() =>
    assertWranglerMode(
      { ...worker, env: { preview: { assets: { directory: './public' } } } },
      'worker',
    ),
  ).toThrow('env.preview.assets.binding');
  expect(() =>
    assertWranglerMode(
      { ...site, env: { preview: { assets: { directory: './public' } } } },
      'assets-only',
    ),
  ).toThrow('env.preview.assets.html_handling');
  expect(() =>
    assertWranglerMode(
      { ...site, env: { preview: { services: [] } } },
      'assets-only',
    ),
  ).toThrow('env.preview.services');
  expect(() =>
    assertWranglerMode({ ...site, env: { preview: null } }, 'assets-only'),
  ).toThrow('env.preview');
});
