#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { parseEnv } from "node:util";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare, Response } from "miniflare";

// Proves each deployed Worker and static asset route through Miniflare and writes the report
// below. Inputs:
// - ULTRAMODERN_WORKSPACE_ROOT: workspace with topology/ and the report
//   (default: the current directory).
// - ULTRAMODERN_WORKERD_ARTIFACT_ROOT: root holding each app's built
//   `<topology path>/.output/cloudflare` (default: the workspace root).
// - ULTRAMODERN_WORKERD_PROOF_FIXTURE: optional JSON runtime data; see
//   validateWorkerdProofFixture for its format.
// - ULTRAMODERN_KEEP_WORKERD=1: keep the Workers serving on their local ports.
const reportRelativePath = ".codex/reports/cloudflare-workerd-ssr/composition-proof.json";
// Mirrors the public website quality gate default for server-rendered HTML.
const defaultSsrHtmlMaxBytes = 250_000;

/**
 * @typedef {import("miniflare").Request} WorkerRequest
 * @typedef {import("miniflare").Response} WorkerResponse
 * @typedef {import("miniflare").V4FetchHandler} Handler
 * @typedef {{route: string, method?: string, id?: string, body?: {jsonrpc?: string, id?: unknown}, expect?: Record<string, unknown>}} SmokeCheck
 * @typedef {{id: string, path: string, kind: string, domain?: string, surfaceProfile?: string,
 *   portEnv?: string, verticalRefs?: string[], deliveryUnit?: {unitId: string, version: string},
 *   moduleFederation?: {verticalRefs?: string[], exposes?: string[]},
 *   api?: {protocol?: string, bff?: {prefix?: string}},
 *   cloudflare?: {distributedSsrProofRoutes?: string[], routes?: {ssr?: string, rpc?: string},
 *     qualityGates?: {budgets?: {ssrHtmlMaxBytes?: number}}, jsonSmokeChecks?: SmokeCheck[]}}} RawApp
 * @typedef {{schemaVersion: number, shell: RawApp, verticals: RawApp[], shells?: RawApp[]}} Topology
 * @typedef {{name: string, main?: string, compatibility_date: string, compatibility_flags?: string[],
 *   vars?: Record<string, string>, assets: {directory: string, binding?: string, run_worker_first?: boolean,
 *     html_handling?: "auto-trailing-slash" | "none", not_found_handling?: "none" | "404-page"},
 *   hyperdrive?: {binding: string, localConnectionString?: string}[],
 *   kv_namespaces?: {binding: string, id: string}[], services?: {binding: string, service: string}[]}} Wrangler
 * @typedef {{schemaVersion: number, kvSeeds: {appId: string, binding: string, entries: {key: string, value: string}[]}[],
 *   ownerTargets: {appId: string, baseUrl: string}[],
 *   shellApiTargets: {shellId: string, appId: string, routePrefix: string, headers: Record<string, string>}[]}} Fixture
 * @typedef {"worker" | "assets-only"} CloudflareMode
 * @typedef {{entryName: string, entryPath: string, urlPath: string, hydrate: boolean}} StaticDocument
 * @typedef {{mode: CloudflareMode, phase: string, documents: StaticDocument[], producer: boolean, consumer: boolean}} StaticDocuments
 * @typedef {{kind: string, schemaVersion: number, identity: {unitId: string, buildMarker: string, releaseVersion: string, sourceRevision: string}, envelopeDigest: string,
 *   surfaces: {apiBackend: string[], backendFederation?: unknown, uiClient: string[], ssr: string[], staticDocuments?: StaticDocuments},
 *   artifacts: {logicalPath: string, kind: string, byteLength: number, sha256: string, runtime: string}[]}} Envelope
 * @typedef {{path: string, type: "CommonJS" | "ESModule"}} WorkerModule
 * @typedef {Awaited<ReturnType<typeof loadApps>>[number]} App
 * @typedef {ReturnType<typeof createWorkerOptions>["executionEvidence"]} Execution
 * @typedef {import("miniflare").V4WorkerOptions} WorkerConfig
 * @typedef {{callerId: string, method: string, requestBody: {contentLength: string|null, contentType: string|null, present: boolean},
 *   response?: {contentType: string|null, status: number}}} RecordedRequest
 * @typedef {RecordedRequest & {url: string, targetAppId?: string}} Outbound
 * @typedef {{binding: string, service: string, pathname: string}} Binding
 * @typedef {{apiBindingRequests: (RecordedRequest & Binding)[], outboundRequests: Outbound[],
 *   fragmentBindingRequests: (Binding & ReturnType<typeof decodeDistributedSsrFragmentRequest> & {callerId: string, method: string})[]}} Recorders
 * @typedef {{targetUrls: Record<string, string>, stop: () => Promise<void>,
 *   start: (runtime: Miniflare, failures: Set<string>, workers: WorkerConfig[], fixture: Fixture) => Promise<void>}} TargetServers
 * @typedef {Omit<Awaited<ReturnType<typeof proveRoute>>, "html">} RouteProof
 * @typedef {{executions: Execution[], staticProofs: Awaited<ReturnType<typeof proveStaticDocuments>>[], apiProofs: Awaited<ReturnType<typeof runApiProofs>>,
 *   proofs: (RouteProof & {shellId: string})[], verticalProofs: (RouteProof & {appId: string})[]}} Report
 */

/**
 * @param {boolean} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}
/** @param {string} absolutePath */
const readJson = (absolutePath) => JSON.parse(fs.readFileSync(absolutePath, "utf-8"));
/** @param {Buffer} bytes */
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
/**
 * @param {string} text
 * @param {number} limit
 */
const diagnosticText = (text, limit) => {
  const bytes = Buffer.from(String(text), "utf8");
  return {
    byteLength: bytes.byteLength,
    preview: bytes.subarray(0, limit).toString("utf8"),
    truncated: bytes.byteLength > limit,
  };
};

class ProofLog extends Log {
  /** @type {ReturnType<typeof diagnosticText>[]} */
  errors = [];

  constructor() {
    super(LogLevel.ERROR);
  }

  /**
   * @override
   * @param {LogLevel} level
   * @param {string} message
   */
  logWithLevel(level, message) {
    if (level === LogLevel.ERROR) {
      this.errors.push(diagnosticText(message, 4096));
      if (this.errors.length > 8) this.errors.shift();
    }
    super.logWithLevel(level, message);
  }
}

/**
 * @param {string} appId
 * @param {string} route
 * @param {WorkerResponse} response
 * @param {string} html
 * @param {ProofLog} log
 * @param {Outbound[]} outboundRequests
 */
const assertSuccessfulSsrResponse = (
  appId,
  route,
  response,
  html,
  log,
  outboundRequests,
) => {
  if (response.status === 200) return;
  const bytes = Buffer.from(html, "utf8");
  throw new Error(
    `${appId} returned HTTP ${response.status} for ${route} in workerd\n` +
      JSON.stringify({
        appId,
        route,
        status: response.status,
        contentType: response.headers.get("content-type"),
        responseBody: { ...diagnosticText(html, 8192), sha256: sha256(bytes) },
        outboundRequests,
        workerErrors: log.errors,
      }),
  );
};
/**
 * @param {string} source
 * @param {string} value
 */
const count = (source, value) => source.split(value).length - 1;
/** @param {string} value */
const normalizePath = (value) => String(value).replace(/\\/gu, "/");
const DISTRIBUTED_SSR_FRAGMENT_REQUEST_HEADER =
  "x-modern-js-fragment-request";

/**
 * @param {string} absoluteDirectory
 * @returns {string[]}
 */
const collectJavaScriptFiles = (absoluteDirectory) => {
  if (!fs.existsSync(absoluteDirectory)) {
    return [];
  }

  return fs
    .readdirSync(absoluteDirectory, { withFileTypes: true })
    .flatMap((entry) => {
      const absolutePath = path.join(absoluteDirectory, entry.name);
      if (entry.isDirectory()) {
        return collectJavaScriptFiles(absolutePath);
      }
      return entry.isFile() && /\.(?:c|m)?js$/u.test(entry.name) ? [absolutePath] : [];
    })
    .sort();
};

/**
 * @param {string} outputRoot
 * @param {string} main
 * @returns {WorkerModule[]}
 */
const createWorkerModules = (outputRoot, main) => {
  const entryPath = path.resolve(outputRoot, main);
  const modulePaths = [
    entryPath,
    ...collectJavaScriptFiles(path.join(outputRoot, "server")),
    ...collectJavaScriptFiles(path.join(outputRoot, "worker")),
  ].filter((modulePath, index, paths) => paths.indexOf(modulePath) === index);

  return modulePaths.map((modulePath) => ({
    type: modulePath.endsWith(".cjs") ? "CommonJS" : "ESModule",
    path: modulePath,
  }));
};

/**
 * @param {string} appId
 * @param {string} appRoot
 * @param {string} outputRoot
 * @param {RawApp} rawApp
 */
const readExecutionEnvelope = (appId, appRoot, outputRoot, rawApp) => {
  // Use the workspace app's own SDK even when proving downloaded output.
  const appRequire = createRequire(path.join(appRoot, "package.json"));
  const sdkRequire = createRequire(appRequire.resolve("@modern-js/ultramodern-app-tools"));
  const {
    MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION: schemaVersion,
    MICROVERTICAL_RELEASE_ENVELOPE_KIND,
    SHELL_RELEASE_ENVELOPE_KIND,
  } = sdkRequire("@modern-js/app-tools-extensions/release-envelope");
  assert(schemaVersion === 6, `${appId} executed envelope owner must use schema 6`);
  /** @type {{MICROVERTICAL_RELEASE_ENVELOPE_PATH: string,
   *   verifyCloudflareReleaseEnvelopeStaging: (root: string, mode: CloudflareMode) => Promise<Envelope | undefined>}} */
  const { MICROVERTICAL_RELEASE_ENVELOPE_PATH, verifyCloudflareReleaseEnvelopeStaging } =
    sdkRequire("@modern-js/app-tools-extensions/release-envelope/framework-output");
  const { assertCloudflareOutput } = sdkRequire("@modern-js/app-tools-extensions/cloudflare-output-verifier");
  const { resolveTopologyDeliveryUnit } = sdkRequire("@modern-js/app-tools-extensions/cloudflare/delivery-unit");
  const envelopePath = path.join(outputRoot, MICROVERTICAL_RELEASE_ENVELOPE_PATH);
  assert(fs.existsSync(envelopePath), `${appId} Cloudflare release envelope is missing`);
  // This is a candidate mode, never inferred from main or missing bundles.
  // The owner reclassifies the complete staging tree, including private route
  // evidence, and requires exact equality with the digest-bound v6 surfaces.
  /** @type {Envelope} */
  const candidate = readJson(envelopePath);
  const marker = candidate.surfaces?.staticDocuments;
  const mode = marker === undefined ? "worker" : marker?.mode;
  assert(mode === "worker" || mode === "assets-only", `${appId} invalid Cloudflare release mode`);
  return Promise.all([
    verifyCloudflareReleaseEnvelopeStaging(outputRoot, mode),
    resolveTopologyDeliveryUnit(appRoot),
  ]).then(([envelope, deliveryUnit]) => {
    assert(
      envelope?.schemaVersion === 6 &&
        envelope.kind === (rawApp.kind === "shell" ? SHELL_RELEASE_ENVELOPE_KIND : MICROVERTICAL_RELEASE_ENVELOPE_KIND),
      `${appId} Cloudflare release kind or schema does not match topology`,
    );
    assert(
      deliveryUnit !== undefined && deliveryUnit.appId === appId &&
        envelope.identity.unitId === deliveryUnit.unitId &&
        envelope.identity.buildMarker === deliveryUnit.buildMarker &&
        envelope.identity.sourceRevision === deliveryUnit.sourceRevision &&
        envelope.identity.releaseVersion === rawApp.deliveryUnit?.version,
      `${appId} executed envelope unit identity is invalid`,
    );
    const { surfaces } = envelope;
    const expected = expectedEnvelopeSurfaces(rawApp.kind, rawApp.surfaceProfile);
    assert(
      matchesSurface(expected.apiBackend, surfaces.apiBackend.length > 0) &&
        Boolean(surfaces.backendFederation) === expected.backendFederation &&
        (surfaces.uiClient.length > 0) === expected.uiClient,
      `${appId} executed envelope surfaces differ from its declared application profile`,
    );
    // Never import a downloaded Worker into Node. The actual entry runs below
    // inside workerd, with the proof's restricted outbound network.
    return Promise.resolve(assertCloudflareOutput({ outputDirectory: outputRoot, mode, deliveryUnit, importWorker: false }))
      .then(() => ({ envelope, envelopePath, mode }));
  });
};

/**
 * @param {App} app
 * @param {Envelope} envelope
 * @param {WorkerModule} module
 */
const bindExecutedModule = (app, envelope, module) => {
  const logicalPath = normalizePath(path.relative(app.outputRoot, module.path));
  assert(
    logicalPath.length > 0 &&
      !logicalPath.startsWith("../") &&
      !path.posix.isAbsolute(logicalPath),
    `${app.id} selected module escapes .output/cloudflare: ${logicalPath}`,
  );
  const artifact = envelope.artifacts.find(
    (candidate) => candidate.logicalPath === logicalPath,
  );
  assert(artifact !== undefined, `${app.id} selected module ${logicalPath} is not envelope-bound`);
  assert(
    artifact.kind === "file",
    `${app.id} selected module ${logicalPath} is bound to a non-file artifact`,
  );
  const bytes = fs.readFileSync(module.path);
  const digest = sha256(bytes);
  assert(
    artifact.byteLength === bytes.byteLength && artifact.sha256 === digest,
    `${app.id} selected module ${logicalPath} differs from its envelope artifact`,
  );
  return {
    byteLength: bytes.byteLength,
    logicalPath,
    runtime: artifact.runtime,
    sha256: digest,
    type: module.type,
  };
};

/**
 * @param {unknown} routes
 * @returns {string[]}
 */
const normalizeRoutes = (routes) => [
  ...new Set(
    (Array.isArray(routes) ? routes : []).filter(
      (route) => typeof route === "string" && route.startsWith("/"),
    ),
  ),
];

// The generator's distributed SSR contract: every expose except the page
// route is a fragment a host can server-render (see distributedSsrExposes).
/** @param {RawApp|undefined} rawApp */
const declaresDistributedSsrExpose = (rawApp) =>
  Array.isArray(rawApp?.moduleFederation?.exposes) &&
  rawApp.moduleFederation.exposes.some(
    (expose) => typeof expose === "string" && expose !== "./Route",
  );

/**
 * Derive what the proof must execute from topology/reference-topology.json.
 *
 * - `ssrRoutes`: routes to prove for a live SSR Worker. A verified static
 *   vertical proves its staged documents instead, including every URL.
 * - `serverRenderedRoutes`: shell routes that must compose distributed SSR
 *   boundaries. `cloudflare.distributedSsrProofRoutes` declares them; without
 *   it the shell's `cloudflare.routes.ssr` is the composition route. An empty
 *   array declares a shell whose MicroVerticals load on the client only.
 * - `serverRenderedRemoteIds`: shell `verticalRefs` whose topology declares a
 *   distributed SSR expose, i.e. the boundaries the shell must server-render.
 */
/** @param {Topology} topology */
export const planWorkerdSsrProof = (topology) => {
  assert(
    topology?.schemaVersion === 1 && Boolean(topology.shell) && Array.isArray(topology.verticals),
    "Invalid topology/reference-topology.json",
  );
  const rawApps = [topology.shell, ...topology.verticals, ...(topology.shells ?? [])];
  const rawAppsById = new Map(rawApps.map((rawApp) => [String(rawApp.id), rawApp]));
  assert(rawAppsById.size === rawApps.length, "Workerd proof requires unique application ids");
  const plans = rawApps.map((rawApp) => {
    const id = String(rawApp.id);
    const kind = rawApp.kind;
    assert(kind === "vertical" || kind === "shell", `${id} has an invalid application kind`);
    const cloudflare = rawApp.cloudflare ?? {};
    const declaredServerRenderedRoutes = cloudflare.distributedSsrProofRoutes;
    const rawVerticalRefs = rawApp.verticalRefs ?? rawApp.moduleFederation?.verticalRefs;
    const verticalRefs = Array.isArray(rawVerticalRefs)
      ? rawVerticalRefs.filter((ref) => typeof ref === "string")
      : [];
    for (const ref of verticalRefs) {
      assert(rawAppsById.get(ref)?.kind === "vertical", `${id} references missing MicroVertical ${ref}`);
    }
    const serverRenderedRemoteIds =
      kind === "shell"
        ? verticalRefs.filter((ref) => declaresDistributedSsrExpose(rawAppsById.get(ref)))
        : [];
    assert(
      declaredServerRenderedRoutes === undefined ||
        (Array.isArray(declaredServerRenderedRoutes) &&
          normalizeRoutes(declaredServerRenderedRoutes).length ===
            declaredServerRenderedRoutes.length),
      `${id} cloudflare.distributedSsrProofRoutes must list unique absolute routes`,
    );
    const serverRenderedRoutes =
      kind !== "shell"
        ? []
        : Array.isArray(declaredServerRenderedRoutes)
          ? normalizeRoutes(declaredServerRenderedRoutes)
          : normalizeRoutes([cloudflare.routes?.ssr]);
    const ssrRoutes = normalizeRoutes([
      ...(Array.isArray(declaredServerRenderedRoutes) ? declaredServerRenderedRoutes : []),
      cloudflare.routes?.ssr,
    ]);
    const apiOnly = rawApp.surfaceProfile === "api-only";
    assert(
      apiOnly || (kind === "vertical" && rawApp.surfaceProfile === "ui-only" && cloudflare.routes?.ssr === undefined) ||
        normalizeRoutes([cloudflare.routes?.ssr]).length === 1,
      `${id} declares no cloudflare.routes.ssr to prove on its own Worker`,
    );
    return {
      apiOnly,
      id,
      kind,
      serverRenderedRemoteIds:
        serverRenderedRoutes.length > 0 ? serverRenderedRemoteIds : [],
      serverRenderedRoutes,
      ssrRoutes,
      verticalRefs,
    };
  });
  assert(
    plans.some((plan) => plan.kind === "shell"),
    "Workerd SSR proof requires at least one shell",
  );
  assert(
    plans.some((plan) => plan.kind === "vertical"),
    "Workerd SSR proof requires at least one MicroVertical or headless API",
  );
  assert(
    topology.shell.kind === "shell" && topology.verticals.every((vertical) => vertical.kind === "vertical") &&
      (topology.shells ?? []).every((shell) => shell.kind === "shell") &&
      plans.every((plan) => !plan.apiOnly || (plan.kind === "vertical" && plan.ssrRoutes.length === 0)),
    "Workerd proof topology membership or API-only SSR routes are invalid",
  );
  return { plans, rawApps };
};

/** @param {string} appRoot */
const readDevVars = (appRoot) => {
  // Local secrets belong to the app, never to the sealed release inventory.
  const devVarsPath = path.join(appRoot, ".dev.vars");
  const vars = fs.existsSync(devVarsPath) ? parseEnv(fs.readFileSync(devVarsPath, "utf8")) : {};
  return Object.fromEntries(Object.entries(vars).map(([name, value]) => {
    assert(typeof value === "string", `Invalid local variable ${name}`);
    return [name, value];
  }));
};

// Release envelope surfaces a unit may carry, from its topology profile. A
// MicroVertical's profile fixes its API backend and backend federation pair. A
// Shell never publishes backend federation; unless it is `ui-only` it may own
// an API backend of its own (its BFF), which must then be bound like any other.
/**
 * @param {string} kind
 * @param {string|undefined} surfaceProfile
 */
export const expectedEnvelopeSurfaces = (kind, surfaceProfile) => {
  const allowsApi = surfaceProfile !== "ui-only";
  return {
    apiBackend:
      kind === "vertical"
        ? allowsApi ? "required" : "forbidden"
        : allowsApi ? "optional" : "forbidden",
    backendFederation: kind === "vertical" && allowsApi,
    uiClient: surfaceProfile !== "api-only",
  };
};

/**
 * @param {string} expected
 * @param {boolean} present
 */
const matchesSurface = (expected, present) =>
  expected === "optional" || present === (expected === "required");

/**
 * A topology path must select one app below the chosen artifact root.
 * @param {string} artifactRoot
 * @param {string} appId
 * @param {string} appPath
 */
export const resolveAppOutputRoot = (artifactRoot, appId, appPath) => {
  assert(typeof appPath === "string" && appPath.length > 0, `${appId} topology path is missing`);
  const segments = normalizePath(appPath).split("/");
  const outputRoot = path.resolve(artifactRoot, appPath, ".output", "cloudflare");
  const relativeOutput = path.relative(artifactRoot, outputRoot);
  assert(
    !path.isAbsolute(appPath) &&
      !path.posix.isAbsolute(normalizePath(appPath)) &&
      !segments.includes("..") &&
      relativeOutput !== path.join(".output", "cloudflare") &&
      relativeOutput !== `..` &&
      !relativeOutput.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeOutput),
    `${appId} topology path ${appPath} escapes the selected artifact root`,
  );
  return outputRoot;
};

/**
 * @param {string} workspaceRoot
 * @param {string} artifactRoot
 * @param {Topology} topology
 * @param {{ports?:Record<string,number>}} overlay
 */
const loadApps = async (workspaceRoot, artifactRoot, topology, overlay) => {
  const { plans, rawApps } = planWorkerdSsrProof(topology);
  const apps = await Promise.all(rawApps.map((rawApp, index) => Promise.try(() => {
    const plan = plans[index];
    assert(plan !== undefined, "Missing Worker proof plan");
    const appPath = rawApp.path;
    const outputRoot = resolveAppOutputRoot(artifactRoot, plan.id, appPath);
    const wranglerPath = path.join(outputRoot, "wrangler.json");
    assert(
      fs.existsSync(wranglerPath),
      `${plan.id} Cloudflare output is missing; run pnpm cloudflare:build first`,
    );
    /** @type {Wrangler} */
    const wrangler = readJson(wranglerPath);
    const domain = rawApp.domain ?? rawApp.id;
    const portEnv = rawApp.portEnv ??
      (plan.kind === "vertical"
        ? `VERTICAL_${String(domain).replace(/[^a-zA-Z0-9]/gu, "_").toUpperCase()}_PORT`
        : undefined);
    assert(typeof portEnv === "string" && portEnv.length > 0, `${plan.id} has no declared port environment name`);
    const configuredPort = process.env[portEnv];
    const port = configuredPort === undefined
      ? Number(overlay.ports?.[plan.id])
      : Number(configuredPort);
    assert(
      Number.isInteger(port) && port > 0 && port <= 65535,
      `${plan.id} has an invalid local proof port from ${portEnv}`,
    );
    const appRoot = path.join(workspaceRoot, appPath);
    return readExecutionEnvelope(plan.id, appRoot, outputRoot, rawApp).then((executedEnvelope) => {
      const { surfaces } = executedEnvelope.envelope;
      const { staticDocuments } = surfaces;
      if (staticDocuments !== undefined) {
        assert(
          plan.kind === "vertical" && rawApp.surfaceProfile === "ui-only" &&
            staticDocuments.phase === "staged" && staticDocuments.mode === executedEnvelope.mode &&
            staticDocuments.documents.length > 0 && surfaces.ssr.length === 0 &&
            ((rawApp.moduleFederation?.exposes?.length ?? 0) === 0 || staticDocuments.producer) &&
            (plan.verticalRefs.length === 0 || staticDocuments.consumer) &&
            (rawApp.cloudflare?.distributedSsrProofRoutes?.length ?? 0) === 0,
          `${plan.id} static documents conflict with the declared application or distributed SSR topology`,
        );
      } else {
        assert(
          plan.apiOnly || normalizeRoutes([rawApp.cloudflare?.routes?.ssr]).length === 1,
          `${plan.id} declares no cloudflare.routes.ssr to prove on its own Worker`,
        );
      }

      return {
        ...plan,
        ssrRoutes: staticDocuments === undefined ? plan.ssrRoutes : [],
        staticDocuments,
        hasApiSurface: Boolean(surfaces.backendFederation),
        path: appPath,
        apiPrefix:
          typeof rawApp.api?.bff?.prefix === "string"
            ? rawApp.api.bff.prefix.replace(/\/+$/u, "")
            : undefined,
        apiProtocol: rawApp.api?.protocol ?? "rest",
        rpcRoute: rawApp.api?.protocol === "rpc" ? rawApp.cloudflare?.routes?.rpc : undefined,
        ssrHtmlMaxBytes: Number(
          rawApp.cloudflare?.qualityGates?.budgets?.ssrHtmlMaxBytes ??
            defaultSsrHtmlMaxBytes,
        ),
        jsonSmokeChecks: Array.isArray(rawApp.cloudflare?.jsonSmokeChecks)
          ? rawApp.cloudflare.jsonSmokeChecks
          : [],
        ...executedEnvelope,
        devVars: executedEnvelope.mode === "worker" ? readDevVars(appRoot) : {},
        outputRoot,
        port,
        wrangler,
      };
    });
  })));
  const staticIds = new Set(apps.filter((app) => app.staticDocuments).map((app) => app.id));
  for (const app of apps) {
    for (const remoteId of app.serverRenderedRemoteIds) {
      assert(!staticIds.has(remoteId), `${app.id} cannot compose static MicroVertical ${remoteId} through distributed SSR`);
    }
  }
  assert(new Set(apps.map((app) => app.wrangler.name)).size === apps.length, "Cloudflare deployment names must be unique");
  return apps;
};

/** @param {App} app */
const workerName = (app) => {
  assert(
    typeof app.wrangler.name === "string" && app.wrangler.name.length > 0,
    `${app.id} wrangler output must define a worker name`,
  );
  return app.wrangler.name;
};

// Wrangler's local Hyperdrive convention: a binding's local PostgreSQL comes from
// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> (the app's .dev.vars, then the proof's
// environment), else its `localConnectionString`.
/** @param {App} app */
const createLocalHyperdrives = (app) => {
  const hyperdrive = Array.isArray(app.wrangler.hyperdrive) ? app.wrangler.hyperdrive : [];
  return Object.fromEntries(
    hyperdrive.map((entry) => {
      assert(
        typeof entry?.binding === "string" && entry.binding.length > 0,
        `${app.id} has an invalid Hyperdrive binding`,
      );
      const variable = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${entry.binding}`;
      const connectionString =
        app.devVars[variable] || process.env[variable] || entry.localConnectionString;
      assert(
        typeof connectionString === "string" && connectionString.length > 0,
        `${app.id} Hyperdrive binding ${entry.binding} needs a local PostgreSQL connection string; set ${variable}`,
      );
      return [entry.binding, connectionString];
    }),
  );
};

const emptyWorkerdProofFixture = Object.freeze({
  schemaVersion: 1,
  kvSeeds: [],
  ownerTargets: [],
  shellApiTargets: [],
});
const httpHeaderName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

/**
 * Validate the runtime data a workspace supplies through
 * ULTRAMODERN_WORKERD_PROOF_FIXTURE (schemaVersion 1):
 *
 * - `kvSeeds[]`: `{ appId, binding, entries: [{ key, value }] }`. Each seed
 *   names a `kv_namespaces` binding of an executed Worker's wrangler.json; the
 *   string entries are written to that native namespace before any request.
 *   Workers sharing a namespace id share its entries, so seeds must agree.
 * - `ownerTargets[]`: `{ appId, baseUrl }`. A MicroVertical's approved HTTPS
 *   origin (`https://host[:port]/`). A Worker's outbound fetch to that origin
 *   is served by the owner's Worker; every other origin stays disabled.
 * - `shellApiTargets[]`: `{ shellId, appId, routePrefix, headers }`. The shell
 *   mounts the owner API under `routePrefix`; each API smoke check is sent to
 *   the shell at `routePrefix + route` with `headers`, and must reach the
 *   owner's `baseUrl + route` and return the owner's status, content type and
 *   body unchanged. Redirects are not followed. An API app without a Shell API
 *   target is proven through the shell's service binding.
 *
 * The proof only executes this data; it never derives it from topology.
 */
/**
 * @param {Fixture} fixture
 * @param {App[]} apps
 */
export const validateWorkerdProofFixture = (fixture, apps) => {
  assert(
    fixture?.schemaVersion === 1 &&
      Array.isArray(fixture.kvSeeds) &&
      Array.isArray(fixture.ownerTargets) &&
      Array.isArray(fixture.shellApiTargets),
    "Invalid Workerd proof fixture",
  );
  const appsById = new Map(apps.filter((app) => app.mode === "worker").map((app) => [app.id, app]));
  const seededKeys = new Set();
  /** @type {Map<string, string>} */
  const sharedValues = new Map();
  for (const seed of fixture.kvSeeds) {
    const app = appsById.get(seed?.appId);
    const namespace = Array.isArray(app?.wrangler.kv_namespaces)
      ? app.wrangler.kv_namespaces.find((candidate) => candidate?.binding === seed.binding)
      : undefined;
    assert(
      typeof seed?.binding === "string" && namespace !== undefined && Array.isArray(seed.entries),
      "Workerd proof KV seed must name an executed Worker's declared kv_namespaces binding",
    );
    for (const entry of seed.entries) {
      const seededKey = JSON.stringify([seed.appId, seed.binding, entry?.key]);
      assert(
        typeof entry?.key === "string" &&
          entry.key.length > 0 &&
          typeof entry.value === "string" &&
          !seededKeys.has(seededKey),
        "Workerd proof KV seeds must contain unique string keys with string values",
      );
      seededKeys.add(seededKey);
      const sharedKey = JSON.stringify([namespace.id, entry.key]);
      assert(
        !sharedValues.has(sharedKey) || sharedValues.get(sharedKey) === entry.value,
        "Workerd proof KV seeds must not conflict in a shared namespace",
      );
      sharedValues.set(sharedKey, entry.value);
    }
  }
  const ownerOrigins = new Set();
  const ownerIds = new Set();
  for (const target of fixture.ownerTargets) {
    const app = appsById.get(target?.appId);
    const url = typeof target?.baseUrl === "string" ? URL.parse(target.baseUrl) : null;
    assert(
      app?.kind === "vertical" && app.staticDocuments === undefined &&
        url?.protocol === "https:" &&
        target.baseUrl === `${url.origin}/` &&
        !ownerOrigins.has(url.origin) &&
        !ownerIds.has(app.id),
      "Workerd proof owner targets must be unique executed MicroVerticals at canonical HTTPS origins",
    );
    ownerOrigins.add(url.origin);
    ownerIds.add(app.id);
  }
  const mounts = new Set();
  for (const target of fixture.shellApiTargets) {
    const shell = appsById.get(target?.shellId);
    const app = appsById.get(target?.appId);
    const mount = JSON.stringify([target?.shellId, target?.appId]);
    const { routePrefix, headers } = target ?? {};
    assert(
      shell?.kind === "shell" &&
        app?.hasApiSurface === true &&
        ownerIds.has(app.id) &&
        typeof routePrefix === "string" &&
        routePrefix.startsWith("/") &&
        !routePrefix.endsWith("/") &&
        !/[?#\\]|%(?:2f|5c)/iu.test(routePrefix) &&
        !routePrefix.split("/").some((segment) => segment === "." || segment === "..") &&
        headers !== null &&
        typeof headers === "object" &&
        !Array.isArray(headers) &&
        Object.entries(headers).every(
          ([name, value]) =>
            httpHeaderName.test(name) && typeof value === "string" && !/[\r\n]/u.test(value),
        ) &&
        !mounts.has(mount),
      "Workerd proof Shell API targets must name one approved owner, an explicit mount and string headers",
    );
    mounts.add(mount);
  }
  return fixture;
};

/**
 * @param {App[]} apps
 * @returns {Fixture}
 */
const readWorkerdProofFixture = (apps) => {
  const location = process.env["ULTRAMODERN_WORKERD_PROOF_FIXTURE"];
  return location === undefined || location === ""
    ? emptyWorkerdProofFixture
    : validateWorkerdProofFixture(readJson(path.resolve(location)), apps);
};

// Wrangler's kv_namespaces binding -> namespace id, as `wrangler dev` binds
// local KV storage.
/** @param {App} app */
const createKvNamespaces = (app) => {
  const namespaces = app.wrangler.kv_namespaces ?? [];
  assert(Array.isArray(namespaces), `${app.id} wrangler kv_namespaces must be an array`);
  return Object.fromEntries(
    namespaces.map((namespace) => {
      assert(
        typeof namespace?.binding === "string" &&
          namespace.binding.length > 0 &&
          typeof namespace.id === "string" &&
          namespace.id.length > 0,
        `${app.id} has an invalid KV namespace binding`,
      );
      return [namespace.binding, namespace.id];
    }),
  );
};

// Write fixture KV entries into every namespace the runtime's Workers bind.
// Workers bound to one namespace id share storage, so each id is seeded once.
/**
 * @param {Miniflare} miniflare
 * @param {App[]} runtimeApps
 * @param {App[]} apps
 * @param {Fixture} fixture
 */
const seedWorkerdProofKv = async (miniflare, runtimeApps, apps, fixture) => {
  /** @type {Map<string, Map<string, string>>} */
  const entriesByNamespace = new Map();
  for (const seed of fixture.kvSeeds) {
    const owner = apps.find((candidate) => candidate.id === seed.appId);
    const binding = owner?.wrangler.kv_namespaces?.find(
      (namespace) => namespace.binding === seed.binding,
    );
    assert(binding !== undefined, `Missing KV binding ${seed.binding}`);
    const { id } = binding;
    /** @type {Map<string, string>} */
    const entries = entriesByNamespace.get(id) ?? new Map();
    for (const entry of seed.entries) entries.set(entry.key, entry.value);
    entriesByNamespace.set(id, entries);
  }
  const seeded = new Set();
  for (const app of runtimeApps) {
    for (const { binding, id } of app.wrangler.kv_namespaces ?? []) {
      const entries = entriesByNamespace.get(id);
      if (entries === undefined || seeded.has(id)) continue;
      const namespace = await miniflare.getKVNamespace(binding, workerName(app));
      for (const [key, value] of entries) {
        await namespace.put(key, value);
        /** @type {unknown} */
        const stored = await namespace.get(key);
        assert(
          stored === value,
          `${app.id} KV namespace ${binding} did not keep seeded key ${key}`,
        );
      }
      seeded.add(id);
    }
  }
};

/** @param {App} app */
const assetOptions = (app) => {
  const { directory, html_handling, not_found_handling } = app.wrangler.assets;
  return {
    directory: path.resolve(app.outputRoot, directory),
    assetConfig: {
      ...(html_handling === undefined ? {} : { html_handling }),
      ...(not_found_handling === undefined ? {} : { not_found_handling }),
    },
  };
};

/**
 * Miniflare requires a source slot, even for its native assets router. An
 * empty ES module registers no handlers. It is not a deployment entry, a
 * binding target, or evidence of execution of a user Worker.
 * @param {App} app
 * @returns {WorkerConfig}
 */
const createAssetsOptions = (app) => ({
  name: workerName(app),
  compatibilityDate: app.wrangler.compatibility_date,
  script: "",
  modules: true,
  assets: { ...assetOptions(app), routerConfig: { has_user_worker: false } },
});

/**
 * @param {App} app
 * @param {string} artifactRoot
 * @param {{serviceBindings:Record<string,Handler>,outboundService:Handler}} extra
 */
const createWorkerOptions = (app, artifactRoot, extra) => {
  const { main, assets } = app.wrangler;
  assert(
    app.mode === "worker" && main === "server/index.mjs" &&
      assets.binding === "ASSETS" && assets.run_worker_first === true,
    `${app.id} invalid Cloudflare Worker dispatch`,
  );
  const modules = createWorkerModules(app.outputRoot, main);
  const boundModules = modules.map((module) =>
    bindExecutedModule(app, app.envelope, module),
  );
  const mainLogicalPath = normalizePath(
    path.relative(app.outputRoot, path.resolve(app.outputRoot, main)),
  );
  const { apiBackend, ssr } = app.envelope.surfaces;
  const dispatchOnly = app.apiOnly || app.staticDocuments !== undefined;
  const selected = new Set(boundModules.map((module) => module.logicalPath));
  const required = new Set([...ssr, ...apiBackend, mainLogicalPath]);
  assert(
    (dispatchOnly ? ssr.length === 0 : ssr.includes(mainLogicalPath)) &&
      selected.size === required.size && [...required].every((logicalPath) => selected.has(logicalPath)),
    `${app.id} Miniflare main, SSR or API modules do not match its envelope surfaces`,
  );

  /** @satisfies {import("miniflare").V4WorkerOptions} */
  const configuration = {
    executionEvidence: {
      appId: app.id,
      apiBackend,
      envelopeDigest: app.envelope.envelopeDigest,
      envelopePath: normalizePath(path.relative(artifactRoot, app.envelopePath)),
      identity: app.envelope.identity,
      main: mainLogicalPath,
      modules: boundModules,
      modulesRoot: normalizePath(path.relative(artifactRoot, app.outputRoot)),
      worker: workerName(app),
    },
    name: workerName(app),
    modules,
    modulesRoot: app.outputRoot,
    routes: [`${workerName(app)}.invalid/*`],
    compatibilityDate: app.wrangler.compatibility_date,
    ...(app.wrangler.compatibility_flags === undefined ? {} : {
      compatibilityFlags: app.wrangler.compatibility_flags,
    }),
    bindings: { ...app.wrangler.vars, ...app.devVars },
    hyperdrives: createLocalHyperdrives(app),
    kvNamespaces: createKvNamespaces(app),
    assets: {
      ...assetOptions(app),
      binding: assets.binding,
      routerConfig: {
        has_user_worker: true,
        invoke_user_worker_ahead_of_assets: assets.run_worker_first,
      },
    },
    ...extra,
  };
  return configuration;
};

/** @typedef {{build?: unknown, appId?: unknown, version?: unknown}} Marker */
/**
 * @param {unknown} value
 * @param {Marker[]} [markers]
 * @returns {Marker[]}
 */
const findReleaseMarkers = (value, markers = []) => {
  if (Array.isArray(value)) {
    for (const item of value) {
      findReleaseMarkers(item, markers);
    }
    return markers;
  }
  if (value === null || typeof value !== "object") {
    return markers;
  }
  if (
    "marker" in value && value.marker !== null &&
    typeof value.marker === "object" &&
    "build" in value.marker && typeof value.marker.build === "string"
  ) {
    markers.push(value.marker);
  }
  for (const nested of Object.values(value)) {
    findReleaseMarkers(nested, markers);
  }
  return markers;
};

/**
 * @param {unknown} value
 * @param {string} key
 */
const jsonPathValue = (value, key) => {
  for (const segment of String(key).split(".")) {
    if (value === null || value === undefined) return undefined;
    value = Reflect.get(Object(value), segment);
  }
  return value;
};

// A bounded summary of an RFC 9457-style problem body, or an Effect tagged error.
/** @param {unknown} body */
const problemSummary = (body) => {
  /** @type {Record<string, string | number>} */
  const problem = {};
  for (const key of ["type", "title", "code", "_tag"]) {
    const field = jsonPathValue(body, key);
    if (typeof field === "string") problem[key] = field.slice(0, 200);
  }
  const status = jsonPathValue(body, "status");
  if (typeof status === "number" && Number.isFinite(status)) problem["status"] = status;
  return problem;
};

/**
 * @param {App} app
 * @param {WorkerResponse} response
 * @param {SmokeCheck} check
 * @param {string} phase
 */
const responseEvidence = async (app, response, check, phase) => {
  const bytes = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get("content-type");
  /** @type {unknown} */
  let body;
  let parseError;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    parseError = error instanceof Error ? error : new Error(String(error));
  }
  assert(
    response.ok,
    `${app.id} ${phase} API response returned HTTP ${response.status}: ${JSON.stringify({
      phase,
      status: response.status,
      contentType,
      sha256: sha256(bytes),
      problem: problemSummary(body),
    })}`,
  );
  if (parseError !== undefined) {
    throw new Error(`${app.id} ${phase} API response is not JSON: ${parseError.message}`);
  }
  let marker;
  if (app.apiProtocol === "rpc") {
    assert(
      typeof app.rpcRoute === "string" && app.rpcRoute.startsWith("/") &&
        check.route === app.rpcRoute && String(check.method).toUpperCase() === "POST" &&
        check.body?.jsonrpc === "2.0" && check.body?.id !== undefined &&
        jsonPathValue(body, "jsonrpc") === "2.0" && jsonPathValue(body, "id") === check.body.id,
      `${app.id} RPC response does not match its declared POST request`,
    );
    assert(
      check.expect !== undefined && check.expect !== null && Object.keys(check.expect).length > 0 &&
        Object.entries(check.expect).every(([key, expected]) =>
          JSON.stringify(jsonPathValue(body, key)) === JSON.stringify(expected)),
      `${app.id} RPC response does not satisfy its declared JSON smoke check`,
    );
  } else {
    const markers = findReleaseMarkers(body);
    marker = markers.find(
      (candidate) =>
        candidate.appId === app.id &&
        candidate.build === app.envelope.identity.buildMarker &&
        candidate.version === app.envelope.identity.releaseVersion,
    );
    assert(marker !== undefined, `${app.id} API response is not tied to its executed release identity`);
  }
  return {
    bodyBase64: bytes.toString("base64"),
    byteLength: bytes.byteLength,
    contentType,
    ...(marker !== undefined ? { releaseMarker: marker } : {}),
    sha256: sha256(bytes),
    status: response.status,
  };
};

/**
 * @param {App} app
 * @param {App} shell
 */
const resolveApiSmokeChecks = (app, shell) => {
  const shellChecks =
    typeof app.apiPrefix === "string" && app.apiPrefix.startsWith("/")
      ? shell.jsonSmokeChecks.filter(
          (check) =>
            typeof check?.route === "string" &&
            (check.route === app.apiPrefix ||
              check.route.startsWith(`${app.apiPrefix}/`)),
        )
      : [];
  const checks = [...app.jsonSmokeChecks, ...shellChecks];
  /** @type {Map<string, SmokeCheck>} */
  const uniqueChecks = new Map();
  for (const check of checks) {
    const key = JSON.stringify([
      String(check.method ?? "GET").toUpperCase(),
      check.route,
      check.body ?? null,
      check.expect ?? null,
      check.id ?? null,
    ]);
    if (!uniqueChecks.has(key)) {
      uniqueChecks.set(key, check);
    }
  }
  return [...uniqueChecks.values()];
};

/** @param {Awaited<ReturnType<typeof responseEvidence>>} evidence */
const responseSummary = ({ contentType, sha256: digest, status }) => ({
  contentType,
  sha256: digest,
  status,
});

/**
 * @param {App[]} apps
 * @param {Miniflare} miniflare
 * @param {App} shell
 * @param {Map<string,Execution>} executionByAppId
 * @param {Fixture} fixture
 * @param {Recorders} recorders
 */
const runApiProofs = async (apps, miniflare, shell, executionByAppId, fixture, recorders) => {
  const results = [];
  for (const app of apps.filter((candidate) => candidate.hasApiSurface)) {
    const jsonSmokeChecks = resolveApiSmokeChecks(app, shell);
    assert(
      jsonSmokeChecks.length > 0,
      `${app.id} has no real Cloudflare API smoke check`,
    );
    // The shell reaches an owner API through the fixture's explicit HTTPS
    // mount, or else through its declared service binding.
    const shellTarget = fixture.shellApiTargets.find(
      (candidate) => candidate.shellId === shell.id && candidate.appId === app.id,
    );
    const ownerTarget = fixture.ownerTargets.find((candidate) => candidate.appId === app.id);
    const binding = shellTarget !== undefined
      ? undefined
      : (shell.wrangler.services ?? []).find(
          (candidate) => candidate.service === workerName(app),
        );
    assert(
      shellTarget !== undefined || binding !== undefined || (app.apiOnly && !shell.verticalRefs.includes(app.id)),
      `${shell.id} has no service binding or Shell API target for ${app.id}`,
    );
    for (const check of jsonSmokeChecks) {
      const method = String(check.method ?? "GET").toUpperCase();
      /** @type {Record<string, string>} */
      const headers = {};
      // A redirect is the response under proof, never a hop to follow.
      /** @type {{method: string, headers: Record<string, string>, redirect: "manual", body?: string}} */
      const init = { method, headers, redirect: "manual" };
      if (check.body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(check.body);
      }
      const direct = await responseEvidence(
        app,
        await (
          await miniflare.getWorker(workerName(app))
        ).fetch(`https://${workerName(app)}.invalid${check.route}`, init),
        check,
        "direct",
      );
      const outboundRequestStart = recorders.outboundRequests.length;
      const shellRoute = shellTarget !== undefined ? `${shellTarget.routePrefix}${check.route}` : check.route;
      const throughShell = shellTarget !== undefined || binding !== undefined
        ? await responseEvidence(
            app,
            await miniflare.dispatchFetch(`https://${workerName(shell)}.invalid${shellRoute}`, {
              ...init,
              headers: { ...headers, ...shellTarget?.headers },
            }),
            check,
            "through-shell",
          )
        : undefined;
      if (throughShell !== undefined) {
        assert(
          direct.status === throughShell.status &&
            direct.sha256 === throughShell.sha256 &&
            direct.contentType === throughShell.contentType,
          `${app.id} direct and through-shell API responses differ: ${JSON.stringify({
            direct: responseSummary(direct),
            throughShell: responseSummary(throughShell),
          })}`,
        );
      }
      const outboundRequests = recorders.outboundRequests.slice(outboundRequestStart);
      if (shellTarget !== undefined) {
        assert(ownerTarget !== undefined && throughShell !== undefined, `Missing owner proof for ${app.id}`);
        const ownerUrl = new URL(check.route, ownerTarget.baseUrl).href;
        assert(
          outboundRequests.some(
            (request) =>
              request.callerId === shell.id &&
              request.targetAppId === app.id &&
              request.url === ownerUrl &&
              request.method === method &&
              request.response?.status === throughShell.status,
          ),
          `${app.id} Shell API proof did not reach its approved HTTPS owner at ${ownerUrl}: ${JSON.stringify(outboundRequests)}`,
        );
      }
      const execution = executionByAppId.get(app.id);
      assert(execution !== undefined, `Missing execution for ${app.id}`);
      const target = {
        appId: app.id,
        envelopeDigest: execution.envelopeDigest,
        worker: workerName(app),
      };
      results.push({
        appId: app.id,
        shellId: shell.id,
        ...(shellTarget !== undefined && ownerTarget !== undefined
          ? {
              httpsTarget: { ...target, baseUrl: ownerTarget.baseUrl },
              outboundRequests,
              shellRoute,
              throughShell,
            }
          : binding !== undefined
            ? { binding: binding.binding, bindingTarget: target, throughShell }
            : { directTarget: target }),
        direct,
        id: check.id,
        method,
        route: check.route,
      });
    }
  }
  return results;
};

/** @param {http.IncomingMessage} request */
const readRequestBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
};

/**
 * @param {http.Server} server
 * @param {number} port
 * @returns {Promise<void>}
 */
const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

/**
 * @param {http.Server} server
 * @returns {Promise<void>}
 */
const closeServer = (server) =>
  new Promise((resolve, reject) => {
    server.close((error) => (error !== undefined ? reject(error) : resolve()));
    server.closeAllConnections();
  });

// Bind the actual public listeners before any runtime can allocate ephemeral
// ports. Keep these sockets until shutdown: releasing reservations and rebinding
// would reintroduce the allocation race (compiled public URLs cannot change).
/**
 * @template T
 * @param {App[]} apps
 * @param {(servers: TargetServers) => Promise<T>} run
 */
export const withWorkerdTargetServers = async (apps, run) => {
  /** @type {http.Server[]} */
  const servers = [];
  /** @type {Miniflare[]} */
  const isolatedVerticalRuntimes = [];
  /** @type {Map<string, Miniflare>} */
  const runtimes = new Map();
  /** @type {Record<string, string>} */
  const targetUrls = {};
  let ready = false;
  /** @type {Set<string>} */
  let failedServices;
  /** @type {Promise<void> | undefined} */
  let stopping;
  const stop = () => stopping ??= (async () => {
    ready = false;
    await Promise.allSettled(servers.map(closeServer));
    await Promise.allSettled(
      isolatedVerticalRuntimes.map((runtime) => runtime.dispose()),
    );
  })();
  try {
    for (const app of apps) {
      assert(
        Number.isInteger(app.port) && app.port > 0,
        `${app.id} requires a configured local port for all-workerd browser proof`,
      );
      const server = http.createServer(async (incoming, outgoing) => {
        try {
          if (!ready) {
            outgoing.writeHead(503, { "content-type": "text/plain" });
            outgoing.end("Workerd proof runtime is not ready");
            return;
          }
          const body = await readRequestBody(incoming);
          if (
            incoming.method === "POST" &&
            incoming.url === "/_ultramodern-proof/service-binding-fault"
          ) {
            /** @type {{appId?: unknown, failed?: unknown}} */
            const command = JSON.parse(body?.toString("utf8") ?? "{}");
            const targetApp = apps.find((candidate) => candidate.id === command.appId);
            assert(targetApp?.mode === "worker", `Unknown service-binding fault target ${String(command.appId)}`);
            const service = workerName(targetApp);
            if (command.failed === true) {
              failedServices.add(service);
            } else {
              failedServices.delete(service);
            }
            outgoing.writeHead(200, { "content-type": "application/json" });
            outgoing.end(JSON.stringify({ failed: failedServices.has(service), service }));
            return;
          }
          // Miniflare's WorkerFetcher owns its own Request implementation.
          // Passing a Node-global Request across that realm boundary makes
          // Miniflare stringify it as "[object Request]" and reject the URL.
          // Keep the internal URL on the target Worker's canonical fake host
          // so Miniflare also selects that Worker's asset namespace.
          const runtime = runtimes.get(app.id);
          assert(runtime !== undefined, `Missing runtime for ${app.id}`);
          const response = await runtime.dispatchFetch(
            `https://${workerName(app)}.invalid${incoming.url ?? "/"}`,
            {
              ...(body === undefined ? {} : { body }),
              headers: Object.fromEntries(
                Object.entries(incoming.headers).map(([name, value]) => [name, String(value)]),
              ),
              ...(incoming.method === undefined ? {} : { method: incoming.method }),
            },
          );
          outgoing.writeHead(
            response.status,
            Object.fromEntries(response.headers.entries()),
          );
          outgoing.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
          outgoing.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          outgoing.end(error instanceof Error ? error.stack ?? error.message : String(error));
        }
      });
      servers.push(server);
      await listen(server, app.port);
      targetUrls[app.id] = `http://127.0.0.1:${app.port}`;
    }
    return await run({
      targetUrls,
      stop,
      async start(miniflare, failures, workerConfigurations, fixture) {
        failedServices = failures;
        for (const app of apps) {
          const runtime = app.kind === "vertical"
            ? await createIsolatedRuntime(
                workerConfigurations, new ProofLog(), app, apps, fixture,
              )
            : miniflare;
          if (runtime !== miniflare) isolatedVerticalRuntimes.push(runtime);
          // Readiness must include actual Worker startup, not just a bound socket.
          await runtime.ready;
          runtimes.set(app.id, runtime);
        }
        ready = true;
      },
    });
  } finally {
    await stop();
  }
};

/**
 * @param {string} tag
 * @param {string} name
 */
const readAttribute = (tag, name) => {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`\\s${escapedName}=(?:"([^"]*)"|'([^']*)')`, "u").exec(tag);
  return match?.[1] ?? match?.[2];
};

/** @param {string} html */
const collectDistributedBoundaries = (html) =>
  [...html.matchAll(/<[a-z][^>]*data-modern-distributed-ssr-boundary=(?:"[^"]+"|'[^']+')[^>]*>/giu)].map(
    (match) => {
      const tag = match[0];
      const key = readAttribute(tag, "data-modern-distributed-ssr-boundary");
      const separator = key?.indexOf("::") ?? -1;
      assert(key !== undefined && separator > 0, `Invalid distributed SSR boundary key ${key}`);
      return {
        buildMarker: readAttribute(tag, "data-modern-distributed-ssr-build"),
        digest: readAttribute(tag, "data-modern-distributed-ssr-digest"),
        expose: key.slice(separator + 2),
        key,
        remote: key.slice(0, separator),
        status: readAttribute(tag, "data-modern-distributed-ssr-status"),
      };
    },
  );

/** @param {string} html */
const collectStylesheetHrefs = (html) =>
  [...html.matchAll(/<link\b[^>]*>/giu)]
    .filter((match) => readAttribute(match[0], "rel")?.split(/\s+/u).includes("stylesheet"))
    .map((match) => readAttribute(match[0], "href"))
    .filter(Boolean);

/** @param {WorkerRequest} request */
const isDistributedSsrFragmentRequest = (request) =>
  request.headers.get(DISTRIBUTED_SSR_FRAGMENT_REQUEST_HEADER) === "1";

/**
 * @param {WorkerRequest} request
 * @param {string} header
 */
const readRequiredFragmentHeader = (request, header) => {
  const value = request.headers.get(header);
  assert(
    typeof value === "string" && value.length > 0,
    `Distributed SSR fragment request is missing ${header}`,
  );
  return value;
};

/** @param {WorkerRequest} request */
const decodeDistributedSsrFragmentRequest = (request) => {
  assert(
    isDistributedSsrFragmentRequest(request),
    "Distributed SSR fragment request is missing its request marker",
  );
  assert(
    request.method === "GET",
    `Distributed SSR fragment request must use GET, received ${request.method}`,
  );

  const boundaryId = readRequiredFragmentHeader(request, "x-modern-distributed-ssr-boundary-id");
  const expose = readRequiredFragmentHeader(request, "x-modern-distributed-ssr-expose");
  const encodedProps = readRequiredFragmentHeader(request, "x-modern-distributed-ssr-props");
  const remote = readRequiredFragmentHeader(request, "x-modern-distributed-ssr-remote");
  const sourceUrl = readRequiredFragmentHeader(request, "x-modern-distributed-ssr-source-url");
  /** @type {unknown} */
  const props = JSON.parse(decodeURIComponent(encodedProps));
  assert(props !== null && typeof props === "object" && !Array.isArray(props), "Fragment props must be an object");
  try {
    new URL(sourceUrl);
  } catch {
    throw new Error("Distributed SSR fragment source URL must be absolute");
  }

  return {
    boundaryId,
    expose,
    props,
    remote,
    sourceUrl,
  };
};

// Miniflare assigns one shared assets storage service inside a multi-worker
// instance. Keep the shell composition runtime intact, but give every directly
// requested MicroVertical its own runtime so its static assets and MF manifest
// cannot resolve from a sibling Worker. Its service bindings still resolve
// through the shared composition runtime. Its KV namespaces are its own, so
// they receive the fixture seeds again.
/**
 * @param {WorkerConfig[]} workers
 * @param {ProofLog} log
 * @param {App} app
 * @param {App[]} apps
 * @param {Fixture} fixture
 */
const createIsolatedRuntime = (workers, log, app, apps, fixture) => {
  const workerOptions = app.mode === "assets-only"
    ? createAssetsOptions(app)
    : workers.find((worker) => worker.name === workerName(app));
  assert(workerOptions !== undefined, `Missing Worker configuration for ${app.id}`);
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      log,
      workers: [workerOptions],
    }),
  );
  if (app.mode === "assets-only") return Promise.resolve(runtime);
  return seedWorkerdProofKv(runtime, [app], apps, fixture).then(
    () => runtime,
    (error) => runtime.dispose().then(() => { throw error; }),
  );
};

/**
 * @param {App} caller
 * @param {Recorders & {composition: {miniflare?: Miniflare}, failedServices: Set<string>}} context
 * @returns {Record<string, Handler>}
 */
const createServiceBindings = (
  caller,
  { apiBindingRequests, composition, failedServices, fragmentBindingRequests },
) => {
  const services = Array.isArray(caller.wrangler.services) ? caller.wrangler.services : [];
  return Object.fromEntries(
    services.map((service) => {
      assert(
        typeof service.binding === "string" && typeof service.service === "string",
        `${caller.id} has an invalid service binding`,
      );
      return [
        service.binding,
        /** @type {Handler} */
        async (request) => {
          if (failedServices.has(service.service)) {
            throw new Error(
              `Injected unavailable service binding ${service.binding} -> ${service.service}`,
            );
          }
          const requestUrl = new URL(request.url);
          /** @type {(RecordedRequest & Binding) | undefined} */
          let apiBindingRequest;
          if (isDistributedSsrFragmentRequest(request)) {
            const fragment = decodeDistributedSsrFragmentRequest(request);
            fragmentBindingRequests.push({
              binding: service.binding,
              boundaryId: fragment.boundaryId,
              callerId: caller.id,
              expose: fragment.expose,
              method: request.method,
              pathname: requestUrl.pathname,
              props: fragment.props,
              remote: fragment.remote,
              service: service.service,
              sourceUrl: fragment.sourceUrl,
            });
          } else {
            apiBindingRequest = {
              binding: service.binding,
              callerId: caller.id,
              method: request.method,
              pathname: requestUrl.pathname,
              requestBody: {
                contentLength: request.headers.get("content-length"),
                contentType: request.headers.get("content-type"),
                present: request.body !== null,
              },
              service: service.service,
            };
            apiBindingRequests.push(apiBindingRequest);
          }
          assert(composition.miniflare !== undefined, "Composition runtime unavailable");
          const target = await composition.miniflare.getWorker(service.service);
          const response = await target.fetch(request);
          if (apiBindingRequest !== undefined) {
            apiBindingRequest.response = {
              contentType: response.headers.get("content-type"),
              status: response.status,
            };
          }
          return response;
        },
      ];
    }),
  );
};

/**
 * @param {App} app
 * @param {string} route
 * @param {import("miniflare").DispatchFetch} fetchRoute
 * @param {App[]} apps
 * @param {Recorders} recorders
 * @param {ProofLog} log
 */
const proveRoute = async (app, route, fetchRoute, apps, recorders, log) => {
  const apiBindingRequestStart = recorders.apiBindingRequests.length;
  const fragmentBindingRequestStart = recorders.fragmentBindingRequests.length;
  const outboundRequestStart = recorders.outboundRequests.length;
  const response = await fetchRoute(`https://${workerName(app)}.invalid${route}`, {
    headers: { accept: "text/html" },
  });
  const html = await response.text();
  const htmlBytes = Buffer.byteLength(html);
  const routeOutboundRequests = recorders.outboundRequests.slice(outboundRequestStart);
  assertSuccessfulSsrResponse(app.id, route, response, html, log, routeOutboundRequests);
  assert(
    response.headers.get("content-type")?.includes("text/html") === true,
    `${app.id} did not return HTML for ${route} in workerd`,
  );
  // Runaway server rendering (for example a worker re-rendering its own
  // route data requests) can still end in an oversized document.
  assert(
    htmlBytes <= app.ssrHtmlMaxBytes,
    `${app.id} rendered ${htmlBytes} bytes for ${route} in workerd, over the ${app.ssrHtmlMaxBytes} byte ssrHtmlMaxBytes budget`,
  );
  assert(
    !html.includes('data-modern-distributed-ssr-status="degraded"'),
    `${app.id} rendered a degraded MicroVertical fallback for ${route} in workerd`,
  );

  const boundaries = collectDistributedBoundaries(html);
  const routeApiBindingRequests = recorders.apiBindingRequests.slice(apiBindingRequestStart);
  const routeFragmentBindingRequests = recorders.fragmentBindingRequests.slice(
    fragmentBindingRequestStart,
  );
  for (const boundary of boundaries) {
    assert(
      boundary.status === "ready",
      `${app.id} did not mark ${boundary.key} as ready for ${route}`,
    );
    assert(
      typeof boundary.buildMarker === "string" && boundary.buildMarker.length > 0,
      `${app.id} ${boundary.key} is missing immutable build provenance`,
    );
    assert(
      /^[a-f\d]{64}$/u.test(boundary.digest ?? ""),
      `${app.id} ${boundary.key} is missing a verified SHA-256 digest`,
    );
    const remote = apps.find((candidate) => candidate.id === boundary.remote);
    assert(
      remote?.kind === "vertical" && !remote.apiOnly && remote.staticDocuments === undefined &&
        app.verticalRefs.includes(remote.id),
      `${app.id} rendered unknown or non-SSR remote ${boundary.remote}`,
    );
    const requests = routeFragmentBindingRequests.filter(
      (request) =>
        request.service === workerName(remote) &&
        request.remote === boundary.remote &&
        request.expose === boundary.expose,
    );
    const renderedCount = boundaries.filter(
      (candidate) => candidate.key === boundary.key,
    ).length;
    assert(
      requests.length === renderedCount &&
        requests.every((request) => request.pathname.includes("/_mf/fragment/")),
      `${app.id} must compose each ${boundary.key} occurrence through its remote service binding`,
    );
  }

  const stylesheetHrefs = collectStylesheetHrefs(html);
  assert(
    new Set(stylesheetHrefs).size === stylesheetHrefs.length,
    `${app.id} rendered duplicate distributed SSR stylesheets for ${route}`,
  );
  assert(
    !routeOutboundRequests.some(({ url }) => /(?:remoteEntry|\.m?js(?:\?|$))/u.test(url)),
    `${app.id} attempted to fetch remote JavaScript during ${route} server rendering`,
  );

  return {
    worker: workerName(app),
    route,
    status: response.status,
    htmlBytes,
    boundaries,
    fragmentBindingRequests: routeFragmentBindingRequests,
    apiBindingRequests: routeApiBindingRequests,
    outboundRequests: routeOutboundRequests,
    stylesheetHrefs,
    degradedBoundaryCount: count(html, 'data-modern-distributed-ssr-status="degraded"'),
    html,
  };
};

/**
 * A successful status alone could be a generic fallback page. Match every
 * response byte-for-byte against the owner's verified, staged HTML artifact.
 * @param {App} app
 * @param {Miniflare} runtime
 * @param {string} artifactRoot
 */
const proveStaticDocuments = (app, runtime, artifactRoot) => {
  assert(app.staticDocuments !== undefined, `${app.id} is missing static document evidence`);
  const origin = `https://${workerName(app)}.invalid`;
  return Array.fromAsync(app.staticDocuments.documents, (document) => {
    const { entryPath, urlPath } = document;
    const logicalPath = app.mode === "assets-only"
      ? path.posix.join("public", decodeURIComponent(urlPath.slice(1)), "index.html")
      : `public/${entryPath}`;
    const artifact = app.envelope.artifacts.find((file) => file.logicalPath === logicalPath);
    assert(
      artifact?.kind === "file" && artifact.runtime === "browser" &&
        app.envelope.surfaces.uiClient.includes(logicalPath),
      `${app.id} static document ${urlPath} is not envelope-bound at ${logicalPath}`,
    );
    const url = new URL(urlPath, origin);
    assert(url.origin === origin, `${app.id} invalid document URL ${urlPath}`);
    const init = /** @type {const} */ ({ headers: { accept: "text/html" }, redirect: "manual" });
    return runtime.dispatchFetch(url.href, init).then((response) => {
      if (app.mode !== "assets-only" || ![301, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      return Promise.resolve(response.body?.cancel()).then(() => {
        assert(
          location !== null && urlPath !== "/" && new URL(location, url).href === `${url.href}/`,
          `${app.id} unexpected static redirect for ${urlPath}: ${location}`,
        );
        return runtime.dispatchFetch(`${url.href}/`, init);
      });
    }).then((response) => response.arrayBuffer().then((buffer) => {
      const bytes = Buffer.from(buffer);
      const digest = sha256(bytes);
      assert(
        response.status === 200 && response.headers.get("content-type")?.split(";")[0] === "text/html" &&
          bytes.byteLength === artifact.byteLength && digest === artifact.sha256,
        `${app.id} ${app.mode} response for ${urlPath} does not match ${logicalPath} (HTTP ${response.status})${response.status === 200 ? "" : `: ${diagnosticText(bytes.toString("utf8"), 1024).preview}`}`,
      );
      assert(bytes.byteLength <= app.ssrHtmlMaxBytes, `${app.id} static document ${urlPath} exceeds ssrHtmlMaxBytes`);
      return { ...document, logicalPath, byteLength: bytes.byteLength, sha256: digest, status: response.status };
    }));
  }).then((documents) => ({
    appId: app.id,
    mode: app.mode,
    envelopeDigest: app.envelope.envelopeDigest,
    envelopePath: normalizePath(path.relative(artifactRoot, app.envelopePath)),
    identity: app.envelope.identity,
    documents,
  }));
};

/**
 * @param {string} reportPath
 * @param {Report} report
 */
const writeReport = (reportPath, report) => {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(
    reportPath,
    `${JSON.stringify(
      {
        schemaVersion: 3,
        runtime: "workerd",
        routes: [...new Set(report.proofs.map((proof) => proof.route))],
        ...report,
      },
      null,
      2,
    )}\n`,
  );
};

const main = async () => {
  const workspaceRoot = path.resolve(process.env["ULTRAMODERN_WORKSPACE_ROOT"] ?? process.cwd());
  // Built `.output/cloudflare` directories may live outside the workspace, for example
  // when a release job proves downloaded artifacts. Topology still comes from
  // the workspace.
  const artifactRoot = path.resolve(
    process.env["ULTRAMODERN_WORKERD_ARTIFACT_ROOT"] || workspaceRoot,
  );
  const reportPath = path.join(workspaceRoot, reportRelativePath);
  const keepWorkerd = process.env["ULTRAMODERN_KEEP_WORKERD"] === "1";
  const apps = await loadApps(
    workspaceRoot,
    artifactRoot,
    readJson(path.join(workspaceRoot, "topology/reference-topology.json")),
    readJson(path.join(workspaceRoot, "topology/local-overlays/development.json")),
  );
  const shells = apps.filter((app) => app.kind === "shell");
  assert(!keepWorkerd || shells.length === 1, "Browser workerd proof requires exactly one shell");
  const fixture = readWorkerdProofFixture(apps);
  const ownerTargetsByOrigin = new Map(
    fixture.ownerTargets.map((target) => [new URL(target.baseUrl).origin, target]),
  );

  /** @type {Recorders} */
  const recorders = {
    apiBindingRequests: [],
    fragmentBindingRequests: [],
    outboundRequests: [],
  };
  /** @type {Set<string>} */
  const failedServices = new Set();
  /** @type {{miniflare?: Miniflare}} */
  const composition = {};
  /** @param {TargetServers} [targetServers] */
  const run = async (targetServers) => {
    const workerApps = apps.filter((app) => app.mode === "worker");
    const workerConfigurations = workerApps.map((app) =>
      createWorkerOptions(app, artifactRoot, {
        serviceBindings: createServiceBindings(app, { ...recorders, composition, failedServices }),
        // The network stays disabled except for the fixture's approved HTTPS
        // owner origins, which are served by the owner's own Worker.
        async outboundService(request) {
          const requestUrl = new URL(request.url);
          /** @type {Outbound} */
          const outboundRequest = {
            callerId: app.id,
            method: request.method,
            requestBody: {
              contentLength: request.headers.get("content-length"),
              contentType: request.headers.get("content-type"),
              present: request.body !== null,
            },
            url: requestUrl.href,
          };
          recorders.outboundRequests.push(outboundRequest);
          const target = ownerTargetsByOrigin.get(requestUrl.origin);
          const owner = apps.find((candidate) => candidate.id === target?.appId);
          if (owner === undefined || failedServices.has(workerName(owner))) {
            return new Response("External network disabled by SSR proof", {
              status: 502,
            });
          }
          assert(composition.miniflare !== undefined, "Composition runtime unavailable");
          outboundRequest.targetAppId = owner.id;
          const response = await (
            await composition.miniflare.getWorker(workerName(owner))
          ).fetch(request);
          outboundRequest.response = {
            contentType: response.headers.get("content-type"),
            status: response.status,
          };
          return response;
        },
      }),
    );
    const executions = workerConfigurations.map((configuration) => configuration.executionEvidence);
    const executionByAppId = new Map(executions.map((execution) => [execution.appId, execution]));
    const workers = workerConfigurations.map(
      ({ executionEvidence: _executionEvidence, ...configuration }) => configuration,
    );
    const log = new ProofLog();
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        log,
        workers,
      }),
    );
    composition.miniflare = miniflare;
    /** @type {Report} */
    const report = { executions, apiProofs: [], proofs: [], verticalProofs: [], staticProofs: [] };

    try {
      await seedWorkerdProofKv(miniflare, workerApps, apps, fixture);
      for (const shell of shells) {
        // Shell routes compose declared server-rendered boundaries through the
        // shell's entry Worker exactly as a browser request would.
        const renderedRemoteIds = new Set();
        for (const route of shell.ssrRoutes) {
          const proof = await proveRoute(
            shell,
            route,
            (url, init) => miniflare.dispatchFetch(url, init),
            apps,
            recorders,
            log,
          );
          assert(
            shell.serverRenderedRoutes.length > 0 || proof.boundaries.length === 0,
            `${shell.id} declares client composition but rendered distributed SSR boundaries for ${route}`,
          );
          if (shell.serverRenderedRoutes.includes(route)) {
            assert(
              shell.serverRenderedRemoteIds.length === 0 || proof.boundaries.length > 0,
              [
                `${shell.id} rendered no distributed SSR boundaries for ${route}`,
                `status ${proof.status}, ${proof.htmlBytes} bytes, ${proof.fragmentBindingRequests.length} fragment requests`,
                ...log.errors.map((error) => `worker error: ${error.preview}`),
                `html: ${diagnosticText(proof.html, 2048).preview}`,
              ].join("\n"),
            );
            for (const boundary of proof.boundaries) {
              renderedRemoteIds.add(boundary.remote);
            }
          }
          const { html: _html, ...recorded } = proof;
          report.proofs.push({ shellId: shell.id, ...recorded });
        }
        for (const remoteId of shell.serverRenderedRemoteIds) {
          assert(
            renderedRemoteIds.has(remoteId),
            `${shell.id} proof routes are missing independently rendered ${remoteId} content`,
          );
        }
        report.apiProofs.push(
          ...(await runApiProofs(apps, miniflare, shell, executionByAppId, fixture, recorders)),
        );
      }

      // Prove each UI in isolation so a sibling can never supply its assets.
      for (const vertical of apps) {
        if (vertical.kind !== "vertical" || vertical.apiOnly) continue;
        const runtimeLog = new ProofLog();
        const runtime = await createIsolatedRuntime(workers, runtimeLog, vertical, apps, fixture);
        try {
          if (vertical.staticDocuments !== undefined) {
            report.staticProofs.push(await proveStaticDocuments(vertical, runtime, artifactRoot));
            continue;
          }
          for (const route of vertical.ssrRoutes) {
            const { html: _html, ...recorded } = await proveRoute(
              vertical,
              route,
              (url, init) => runtime.dispatchFetch(url, init),
              apps,
              recorders,
              runtimeLog,
            );
            report.verticalProofs.push({ appId: vertical.id, ...recorded });
          }
        } finally {
          await runtime.dispose();
        }
      }

      writeReport(reportPath, report);
      if (keepWorkerd) {
        assert(targetServers !== undefined && shells[0] !== undefined, "Missing browser proof targets");
        await targetServers.start(
          miniflare,
          failedServices,
          workers,
          fixture,
        );
        console.log(`WORKERD_TARGET_URLS=${JSON.stringify(targetServers.targetUrls)}`);
        console.log(`WORKERD_URL=${targetServers.targetUrls[shells[0].id]}`);
        await new Promise((resolve) => {
          process.once("SIGINT", resolve);
          process.once("SIGTERM", resolve);
        });
      }
    } finally {
      await targetServers?.stop();
      await miniflare.dispose();
    }

    console.log(`Workerd SSR composition proof passed for ${shells.length} shell(s): ${reportPath}`);
  };
  if (keepWorkerd) {
    await withWorkerdTargetServers(apps, run);
  } else {
    await run();
  }
};

if (import.meta.main) {
  await main();
}
