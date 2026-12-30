#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { validateApp } from './ultramodern-cloudflare-proof.mjs';
import {
  readGeneratedContractView as readPublicSurfaceView,
  resolvePublicSurface,
} from './generate-public-surface-assets.mjs';

const workspaceRoot = path.resolve(
  process.env['ULTRAMODERN_WORKSPACE_ROOT'] ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..'),
);
const topologyPath = path.join(workspaceRoot, 'topology/reference-topology.json');
const localOverlayPath = path.join(
  workspaceRoot,
  'topology/local-overlays/development.json',
);
const defaultOut = path.join(
  workspaceRoot,
  '.codex/reports/cloudflare-version-proof/public-url-proof.json',
);

/**
 * @typedef {NonNullable<NonNullable<Parameters<typeof validateApp>[0]['deploy']>['cloudflare']>} Cloudflare
 * @typedef {{
 *   id: string, kind: 'shell' | 'vertical', domain?: string, path: string,
 *   api?: {stem: string}, surfaceProfile?: string, cloudflare: Cloudflare,
 *   moduleFederation?: {exposes?: string[]},
 *   deliveryUnit?: {unitId: string, buildMarker: string}, backendFederation?: object
 * }} TopologyApp
 * @typedef {ReturnType<typeof releaseIdentityFor>} Identity
 * @typedef {Awaited<ReturnType<typeof readGeneratedContractView>>['apps'][number]} GeneratedApp
 */

/** @param {string} filePath */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/** @param {string} value */
function toKebabCase(value) {
  return String(value)
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^a-zA-Z0-9._-]+/gu, '-')
    .replace(/[._]+/gu, '-')
    .toLowerCase()
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

/** @param {string} value */
function toEnvSegment(value) {
  return toKebabCase(value).replace(/-/gu, '_').toUpperCase();
}

/** @param {TopologyApp} app */
function appNamespace(app) {
  return app.kind === 'shell' ? 'shell' : (app.domain ?? app.id);
}

// Deployed workers carry the release identity their build derived from the
// topology generation marker and the source revision, so the proof expects
// that same identity for the revision it is proving.
/** @param {TopologyApp} app */
function releaseIdentityFor(app) {
  const unitId = app.deliveryUnit?.unitId;
  const generationBuildMarker = app.deliveryUnit?.buildMarker;
  if (
    typeof unitId !== 'string' ||
    unitId.length === 0 ||
    typeof generationBuildMarker !== 'string' ||
    generationBuildMarker.length === 0
  ) {
    throw new Error(
      `${app.id} is missing its generated delivery-unit identity`,
    );
  }
  return {
    unitId,
    ...resolveUltramodernReleaseIdentity({
      generationBuildMarker,
      unitId,
      workspaceRoot,
    }),
  };
}

/** @param {(TopologyApp & {emitsUi: boolean})} app @param {Identity} identity */
function createDeliveryUnit(app, identity) {
  return {
    ...app.deliveryUnit,
    ...identity,
    surfaces: {
      ...(app.emitsUi ? { ui: { ...identity, surface: 'ui' } } : {}),
      ...(Boolean(app.api) ? { api: { ...identity, surface: 'api' } } : {}),
    },
  };
}

function createPublicHead() {
  return {
    alternates: {
      hreflang: ['en', 'cs'],
      xDefault: 'en',
    },
  };
}

/** @param {TopologyApp} app */
function createRpcProbe(app) {
  if (app.api == null) throw new Error(`${app.id} is missing its RPC API`);
  const id = `${app.id}-cloudflare-proof`;
  return {
    method: 'POST',
    body: { jsonrpc: '2.0', id, method: 'list', params: { limit: 1 } },
    expect: { id, 'result.items.0.id': `starter-${app.api.stem}` },
  };
}

/** @param {TopologyApp} app */
function createWorkerBindingName(app) {
  return `VERTICAL_${toEnvSegment(app.domain ?? app.id)}_WORKER`;
}

/** @param {GeneratedApp} app */
function createProofTarget(app) {
  const cloudflare = app.deploy?.cloudflare;
  return {
    appId: app.id,
    marker: app.marker,
    exposes: app.moduleFederation.exposes,
    cloudflare: {
      workerName: cloudflare?.workerName,
      publicUrlEnv: cloudflare?.publicUrlEnv,
      routes: cloudflare?.routes,
      serviceBindings: cloudflare?.serviceBindings,
      jsonSmokeChecks: cloudflare?.jsonSmokeChecks,
    },
    publicSurface: app.routes?.publicSurface,
    ...(app.backendFederation != null
      ? { backendFederation: app.backendFederation }
      : {}),
    ...(app.serverExecution != null ? { serverExecution: app.serverExecution } : {}),
    ...(app.deliveryUnit != null ? { deliveryUnit: app.deliveryUnit } : {}),
  };
}

/** @param {TopologyApp} app @param {TopologyApp[]} apps @param {Map<string, Identity>} identities */
function createShellServiceBindingProof(app, apps, identities) {
  if (app.kind !== 'shell') {
    return undefined;
  }

  const bindings = apps
    .filter(candidate => candidate.kind !== 'shell' && Boolean(candidate.api))
    .map(candidate => {
      const rpc = candidate.cloudflare.routes?.rpc;
      const route = rpc ?? candidate.cloudflare.routes?.apiReadiness;
      if (typeof route !== 'string') throw new Error(`${candidate.id} is missing its service binding route`);
      const identity = identities.get(candidate.id);
      if (identity === undefined) throw new Error(`${candidate.id} is missing its release identity`);
      return {
        appId: candidate.id,
        binding: createWorkerBindingName(candidate),
        route,
        service: candidate.cloudflare.workerName,
        interface: 'fetch',
        ...(Boolean(rpc)
          ? createRpcProbe(candidate)
          : { expectedMarker: identity.buildMarker }),
      };
    });

  return bindings.length > 0 ? bindings : undefined;
}

async function readGeneratedContractView() {
  /** @type {{schemaVersion: number, shell: TopologyApp, verticals: TopologyApp[], shells?: TopologyApp[]}} */
  const topology = readJson(topologyPath);
  /** @type {{serverExecution?: Record<string, object>}} */
  const localOverlay = readJson(localOverlayPath);
  if (topology.schemaVersion !== 1 || !Boolean(topology.shell) || !Array.isArray(topology.verticals)) {
    throw new Error('Invalid topology/reference-topology.json');
  }
  const apps = [topology.shell, ...topology.verticals, ...(topology.shells ?? [])];
  const publicApps = new Map((await readPublicSurfaceView()).apps.map(app => [app.id, app]));
  const identities = new Map(apps.map(app => [app.id, releaseIdentityFor(app)]));
  return {
    sourcePath: topologyPath,
    apps: await Promise.all(apps.map(async app => {
      if (typeof app.path !== 'string' || app.path.length === 0 || !Boolean(app.cloudflare)) {
        throw new Error(`${app.id} is missing its topology path or Cloudflare contract`);
      }
      const identity = identities.get(app.id);
      if (identity === undefined) throw new Error(`${app.id} is missing its release identity`);
      const publicApp = publicApps.get(app.id);
      if (publicApp === undefined) throw new Error(`${app.id} is missing its public surface contract`);
      const serverExecution = localOverlay.serverExecution?.[app.id];
      const serviceBindings = createShellServiceBindingProof(app, apps, identities);
      return {
        id: app.id,
        deploy: {
          cloudflare: {
            ...app.cloudflare,
            ...(serviceBindings !== undefined ? { serviceBindings } : {}),
          },
        },
        i18n: { namespace: appNamespace(app) },
        moduleFederation: { exposes: app.moduleFederation?.exposes ?? [] },
        marker: { appId: app.id, build: identity.buildMarker },
        deliveryUnit: createDeliveryUnit(
          {
            ...app,
            emitsUi: app.kind === 'shell' || app.surfaceProfile !== 'api-only',
          },
          identity,
        ),
        ...(app.backendFederation != null ? { backendFederation: app.backendFederation } : {}),
        ...(serverExecution != null
          ? { serverExecution }
          : {}),
        routes: {
          publicHead: createPublicHead(),
          publicSurface: await resolvePublicSurface(publicApp),
        },
        styling: { federation: { rootSelector: `[data-app-id="${app.id}"]` } },
      };
    })),
  };
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{appId: string | undefined, out: string | undefined, requirePublicUrls: boolean, help?: boolean}} */
  const parsed = {
    appId: undefined,
    out: defaultOut,
    requirePublicUrls: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      continue;
    } else if (arg === '--app') {
      parsed.appId = argv[index + 1];
      index += 1;
    } else if (arg === '--out') {
      parsed.out = argv[index + 1];
      index += 1;
    } else if (arg === '--require-public-urls') {
      parsed.requirePublicUrls = true;
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return parsed;
}

function printHelp() {
  process.stdout.write(`Usage:
  ultramodern-create ultramodern cloudflare-proof [--app workspace] [--out evidence.json] [--require-public-urls]

Set each app's public URL using the contract env key, for example:
  ULTRAMODERN_PUBLIC_URL_WORKSPACE=https://workspace.example.workers.dev
`);
}

/** @param {boolean} condition @param {string} message */
function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help === true) {
    printHelp();
    return 0;
  }

  const contract = await readGeneratedContractView();
  const apps = Boolean(args.appId)
    ? contract.apps.filter(app => app.id === args.appId)
    : contract.apps;
  assert(apps.length > 0, `No generated app matched ${args.appId}`);

  const results = [];
  const skipped = [];
  for (const app of apps) {
    const publicUrlEnv = app.deploy?.cloudflare?.publicUrlEnv;
    const publicUrl = publicUrlEnv && process.env[publicUrlEnv];
    if (publicUrl === undefined || publicUrl === '') {
      const skippedEntry = {
        appId: app.id,
        status: args.requirePublicUrls ? 'fail' : 'skipped',
        publicUrlEnv,
        reason: 'public URL environment variable is not set',
      };
      skipped.push(skippedEntry);
      if (args.requirePublicUrls) {
        throw new Error(`${app.id} requires ${publicUrlEnv}`);
      }
      continue;
    }
    results.push(await validateApp(app, publicUrl));
  }

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    status: results.length > 0 ? 'pass' : 'skipped',
    contractPath: contract.sourcePath,
    proofTargets: apps.map(createProofTarget),
    results,
    skipped,
  };

  if (args.out === undefined) throw new Error('--out requires a path');
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(
    `[cloudflare-version-proof] ${report.status}: ${args.out}\n`,
  );
  return 0;
}

main().then(
  exitCode => {
    process.exitCode = exitCode;
  },
  error => {
    process.stderr.write(`[cloudflare-version-proof] ${error.message}\n`);
    process.exitCode = 1;
  },
);
