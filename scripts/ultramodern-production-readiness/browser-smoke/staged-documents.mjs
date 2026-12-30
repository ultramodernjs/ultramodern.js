import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  documentReferences,
  stylesheetReferences,
} from '../../../packages/solutions/app-tools-extensions/src/release-envelope/browser-documents.ts';
import {
  createBrowserResolver,
  isBrowserContainerType,
  isScript,
  publicBase,
} from '../../../packages/solutions/app-tools-extensions/src/release-envelope/browser-references.ts';
import {
  staticDocumentPath,
  staticReleaseDocuments,
} from '../../ultramodern-publish/lib/renderer-release-binding.mjs';
import { isBrowserConsumer, isBrowserProducer } from './contract.mjs';

/**
 * @typedef {ReturnType<typeof staticReleaseDocuments>} StaticDocuments
 * @typedef {StaticDocuments['documents'][number] & {logicalPath:string,byteLength:number,sha256:string}} DocumentEvidence
 * @typedef {{kind:string, logicalPath:string, runtime:string, byteLength?:number, sha256?:string}} Artifact
 * @typedef {Record<string,unknown>} Fields
 */

/** @param {unknown} value @param {string} label @returns {asserts value} */
function check(value, label) {
  if (!Boolean(value)) throw new Error(`Invalid staged release: ${label}.`);
}

/** @param {unknown} value @returns {value is Fields} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Independently reconstruct the final documents from hash-verified files, not
 * the exemption requested by the envelope. Mixed releases still need live SSR.
 * @param {{root:string,target:string,identity:Fields,renderer:ReturnType<typeof import('../../ultramodern-publish/lib/renderer-release-binding.mjs').assertReleaseEnvelopeRendererBinding>,artifacts:Artifact[],surfaces:{uiClient:string[],ssr:string[],staticDocuments?:unknown}}} input
 */
export function verifyStagedDocuments({
  root,
  target,
  identity,
  artifacts,
  surfaces,
  renderer,
}) {
  const cloudflare = target === 'cloudflare';
  const spec = cloudflare ? 'server/route.json' : 'route.json';
  const files = new Map(artifacts.map(file => [file.logicalPath, file]));
  const ui = new Set(surfaces.uiClient);
  const marker =
    surfaces.staticDocuments === undefined
      ? undefined
      : staticReleaseDocuments(
          surfaces.staticDocuments,
          target,
          surfaces.uiClient,
        );
  const mode = marker?.mode ?? (cloudflare ? 'worker' : 'node');
  check(
    marker === undefined || marker.phase === 'staged',
    'expected staged staticDocuments',
  );
  for (const file of [
    'public/route.json',
    'public/routes-manifest.json',
    'public/renderer-build.json',
  ])
    check(
      !files.has(file) && !fs.existsSync(path.join(root, file)),
      `private file published at ${file}`,
    );
  /** @param {string} name @param {string} runtime */
  function required(name, runtime) {
    const file = files.get(name);
    check(
      file?.kind === 'file' &&
        file.runtime === runtime &&
        file.byteLength &&
        file.sha256,
      `missing or invalid bound ${name}`,
    );
    return {
      logicalPath: name,
      byteLength: file.byteLength,
      sha256: file.sha256,
    };
  }
  const deployment = cloudflare ? 'cloudflare-deployment' : 'nodejs-deployment';
  /** @param {string} name @param {string} [runtime] @returns {Fields} */
  function json(name, runtime = deployment) {
    required(name, runtime);
    const data = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
    check(record(data), `invalid ${name}`);
    return data;
  }
  /** @type {DocumentEvidence[]} */
  const documents = [];
  if (ui.size === 0 && !files.has(spec)) return { marker, documents };
  const { ssg, routes } = json(spec);
  check(
    Array.isArray(routes) && routes.every(record),
    'invalid private routes',
  );
  if (ui.size === 0)
    check(
      !routes.some(
        route =>
          route['isSSG'] ||
          route['isSSR'] ||
          route['bundle'] ||
          route['worker'],
      ),
      'headless release cannot declare UI routes',
    );
  if (surfaces.ssr.length > 0) {
    const entries = routes.filter(
      route =>
        route['isSSG'] !== true &&
        route['isApi'] !== true &&
        route['isSSR'] !== false &&
        (route['isSSR'] === true ||
          route['isRSC'] === true ||
          route['isStream'] === true ||
          route[cloudflare ? 'worker' : 'bundle'] !== undefined),
    );
    check(entries.length, 'live UI is missing an SSR route');
    for (const route of entries) {
      const module = route[cloudflare ? 'worker' : 'bundle'];
      check(
        typeof module === 'string' &&
          module !== 'index.js' &&
          module !== 'server/index.mjs' &&
          isScript(module) &&
          surfaces.ssr.includes(module),
        `unbound SSR route ${String(route['urlPath'])}`,
      );
      required(module, cloudflare ? 'workerd' : 'nodejs');
    }
  }
  if (marker === undefined && ssg === undefined) {
    check(
      !routes.some(route => route['isSSG'] === true),
      'missing route.json.ssg evidence',
    );
    return { marker, documents };
  }
  check(
    record(ssg) &&
      Object.keys(ssg).length === 4 &&
      ssg['version'] === 1 &&
      Array.isArray(ssg['expected']) &&
      Array.isArray(ssg['skipped']) &&
      Array.isArray(ssg['unresolved']) &&
      Array.isArray(routes),
    `missing ${spec}.ssg evidence`,
  );
  const expected = new Map();
  for (const item of ssg['expected']) {
    check(
      record(item) && !expected.has(item['urlPath']),
      'duplicate expected document',
    );
    expected.set(item['urlPath'], item);
  }
  for (const skip of ssg['skipped']) {
    check(
      record(skip) &&
        expected.get(skip['urlPath'])?.entryName === skip['entryName'] &&
        expected.delete(skip['urlPath']),
      'unexpected skipped document',
    );
  }
  let live = false;
  for (const route of routes) {
    check(
      record(route) && typeof route['urlPath'] === 'string',
      'invalid route',
    );
    const {
      entryName,
      urlPath,
      entryPath,
      isSSG,
      isSPA,
      isSSR,
      hydrate = true,
    } = route;
    const dispatch =
      ['isApi', 'isSSR', 'isRSC', 'isStream'].some(
        key => route[key] !== undefined && route[key] !== false,
      ) ||
      route['bundle'] !== undefined ||
      route['worker'] !== undefined;
    if (isSSG !== true) {
      if (
        dispatch ||
        entryName !== undefined ||
        isSPA !== true ||
        typeof entryPath !== 'string' ||
        !entryPath.startsWith('public/')
      )
        live = true;
      continue;
    }
    check(
      !dispatch &&
        isSSR === false &&
        isSPA === true &&
        typeof hydrate === 'boolean' &&
        typeof entryName === 'string' &&
        typeof entryPath === 'string' &&
        isDeepStrictEqual(expected.get(urlPath), {
          entryName,
          urlPath,
          entryPath,
        }) &&
        expected.delete(urlPath),
      `unexpected static route ${urlPath}`,
    );
    const document = { entryName, urlPath, entryPath, hydrate };
    const file = staticDocumentPath(document, { mode, phase: 'staged' });
    check(ui.has(file), `unbound document ${file}`);
    const evidence = required(file, 'browser');
    check(
      fs.readFileSync(path.join(root, file), 'utf8').trim(),
      `empty document ${file}`,
    );
    documents.push({ ...document, ...evidence });
  }
  check(expected.size === 0, 'missing finalized document');
  documents.sort((a, b) =>
    a.urlPath < b.urlPath ? -1 : a.urlPath > b.urlPath ? 1 : 0,
  );
  const complete =
    documents.length > 0 &&
    !live &&
    ssg['skipped'].length === 0 &&
    ssg['unresolved'].length === 0;
  check(
    complete === Boolean(marker),
    'staticDocuments does not match finalized route.json.ssg',
  );
  if (marker !== undefined) {
    check(
      isDeepStrictEqual(
        marker.documents,
        documents.map(({ entryName, urlPath, entryPath, hydrate }) => ({
          entryName,
          urlPath,
          entryPath,
          hydrate,
        })),
      ),
      'staticDocuments differs from route.json.ssg',
    );
    for (const file of marker.clientExecution) required(file, 'browser');
    const build = json(
      cloudflare ? 'server/renderer-build.json' : 'renderer-build.json',
    );
    const entries = build['entries'];
    check(
      renderer &&
        build['buildId'] === identity['buildMarker'] &&
        build['sourceRevision'] === identity['sourceRevision'] &&
        record(entries) &&
        isDeepStrictEqual(
          entries[renderer.rendererIdentity.entryName],
          renderer.rendererIdentity,
        ) &&
        isDeepStrictEqual(build['routerBindings'], renderer.routerBindings),
      'renderer-build.json release identity drift',
    );
    for (const { entryName } of documents) {
      const entry = entries[entryName];
      check(
        isDeepStrictEqual(entry, { ...renderer.rendererIdentity, entryName }),
        `renderer identity drift for ${entryName}`,
      );
    }
    if (mode === 'node') {
      required('index.js', deployment);
      required('package.json', deployment);
    } else {
      const { main, assets } = json('wrangler.json');
      check(
        record(assets) && assets['directory'] === './public',
        'wrong Wrangler assets directory',
      );
      if (mode === 'worker') {
        check(
          main === 'server/index.mjs' &&
            assets['binding'] === 'ASSETS' &&
            assets['run_worker_first'] === true,
          'wrong Wrangler Worker dispatch',
        );
        required(main, deployment);
        required('package.json', deployment);
        const manifest = json('server/modern-worker-manifest.json');
        const workerSpec = manifest['routeSpec'];
        check(
          record(workerSpec) &&
            workerSpec['file'] === spec &&
            Array.isArray(workerSpec['routes']) &&
            workerSpec['routes'].length === routes.length &&
            workerSpec['routes'].every(
              (item, index) =>
                record(item) &&
                ['urlPath', 'entryName', 'entryPath'].every(
                  key => item[key] === routes[index]?.[key],
                ) &&
                ['isSSG', 'isSSR', 'isSPA'].every(
                  key => item[key] === (routes[index]?.[key] === true),
                ) &&
                item['workerExists'] === false &&
                item['worker'] === undefined &&
                item['routeDataWorker'] === undefined,
            ),
          'Worker routeSpec drift',
        );
        const unit = manifest['deliveryUnit'];
        const built = json(
          'public/ultramodern-build.json',
          'release-identity-metadata',
        );
        check(
          record(built['deliveryUnit']) &&
            record(built['surfaces']) &&
            isDeepStrictEqual(unit, {
              ...built['deliveryUnit'],
              surfaces: { ui: built['surfaces']['ui'] },
            }),
          'Worker UI identity drift',
        );
        check(
          record(unit) &&
            ['unitId', 'buildMarker', 'sourceRevision'].every(
              key => unit[key] === identity[key],
            ) &&
            manifest['bff'] === undefined,
          'Worker manifest identity or API drift',
        );
      } else {
        check(
          main === undefined &&
            assets['binding'] === undefined &&
            assets['run_worker_first'] === undefined &&
            assets['html_handling'] === 'auto-trailing-slash' &&
            (assets['not_found_handling'] === 'none' ||
              assets['not_found_handling'] === '404-page'),
          'wrong Wrangler assets-only mode',
        );
        for (const name of [
          'server/index.mjs',
          'server/modern-worker-manifest.json',
          'package.json',
          'worker',
        ])
          check(
            !fs.existsSync(path.join(root, name)),
            `assets-only cannot contain ${name}`,
          );
      }
    }
  }
  if (documents.length > 0) {
    const metadata = json(
      'release/microvertical-release-identity-carriers.json',
      'release-identity-metadata',
    );
    check(
      metadata['schemaVersion'] === 1 &&
        metadata['kind'] === 'ultramodern-release-identity-carriers' &&
        isDeepStrictEqual(metadata['identity'], identity) &&
        Array.isArray(metadata['carriers']) &&
        metadata['carriers'].every(record) &&
        Object.keys(metadata).length === 4,
      'document carrier identity mismatch',
    );
    const paths = [
      ...documents.map(doc => doc.logicalPath),
      ...surfaces.uiClient.filter(file => /\.[cm]?js$/u.test(file)),
    ].sort((a, b) => a.localeCompare(b));
    const carried = metadata['carriers'].filter(
      item =>
        Array.isArray(item['surfaces']) &&
        item['surfaces'].includes('uiClient'),
    );
    check(
      (marker === undefined ||
        carried.length === metadata['carriers'].length) &&
        isDeepStrictEqual(
          carried,
          paths.map(name => ({
            ...required(name, 'browser'),
            surfaces: ['uiClient'],
          })),
        ),
      'document and module carriers must match all UI bytes',
    );
  }
  return { marker, documents };
}

/**
 * A consuming shell may have a private compiler manifest. Only the producer
 * serves that manifest and its entry; neither role publishes the route graph.
 * Re-resolve the compiler's declared assets against the verified inventory.
 * @param {string} root
 * @param {string} target
 * @param {{artifacts:Artifact[], surfaces:{uiClient:string[],staticDocuments?:StaticDocuments},documents:DocumentEvidence[]}} proof
 * @param {import('./contract.mjs').BrowserApp} [app]
 */
export function verifyBrowserPublication(
  root,
  target,
  { artifacts, surfaces, documents },
  app,
) {
  const cloudflare = target === 'cloudflare';
  const browser = cloudflare ? 'public/' : '';
  const internal = cloudflare ? 'server/' : '';
  const files = new Set(
    artifacts
      .filter(file => file.kind === 'file')
      .map(file => file.logicalPath),
  );
  const ui = new Set(surfaces.uiClient);
  const marker = surfaces.staticDocuments;
  const manifestPath = files.has(`${browser}mf-manifest.json`)
    ? `${browser}mf-manifest.json`
    : `${internal}mf-manifest.json`;
  /** @param {string} name */
  function read(name) {
    check(files.has(name), `missing bound browser input ${name}`);
    return JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  }
  const routesPath = `${internal}routes-manifest.json`;
  for (const name of [routesPath, manifestPath])
    check(
      files.has(name) || !fs.existsSync(path.join(root, name)),
      `missing bound browser input ${name}`,
    );
  const manifest = files.has(manifestPath) ? read(manifestPath) : undefined;
  check(
    manifest === undefined ||
      (Array.isArray(manifest?.exposes) &&
        Array.isArray(manifest.remotes) &&
        (manifest.shared === undefined || Array.isArray(manifest.shared))),
    'invalid mf-manifest.json',
  );
  const producer = Boolean(manifest?.exposes.length);
  const consumer = Boolean(manifest?.remotes.length);
  check(
    !(app !== undefined && isBrowserProducer(app) && !producer) &&
      !(app !== undefined && isBrowserConsumer(app) && !consumer) &&
      (marker === undefined ||
        (marker.producer === producer && marker.consumer === consumer)),
    'browser federation publication does not match producer/consumer demand',
  );
  const forbidden = [
    ...(cloudflare
      ? [
          'mf-manifest.json',
          'routes-manifest.json',
          producer ? 'server/mf-manifest.json' : 'public/mf-manifest.json',
        ]
      : [
          'public/mf-manifest.json',
          'public/remoteEntry.js',
          'public/mf-route-css.json',
        ]),
    ...(producer
      ? []
      : [`${browser}mf-route-css.json`, `${browser}remoteEntry.js`]),
  ];
  for (const name of forbidden)
    check(
      !fs.existsSync(path.join(root, name)),
      `unexpected browser publication ${name}`,
    );
  if (ui.size === 0) {
    check(manifest === undefined, 'undeclared browser federation manifest');
    return;
  }
  if (manifest !== undefined && !producer) {
    const entry = manifest.metaData?.remoteEntry;
    check(
      entry?.name === '' &&
        entry.path === '' &&
        isBrowserContainerType(entry.type),
      'private consumer manifest cannot declare a remoteEntry',
    );
  }
  const resolve = createBrowserResolver(files, browser, path.posix);
  const base =
    manifest !== undefined ? publicBase(manifest.metaData?.publicPath) : '/';
  const needsScripts =
    marker === undefined ||
    producer ||
    consumer ||
    documents.some(item => item.hydrate);
  const executions = new Set();
  const stylesheets = new Set();
  /** @param {string} file */
  function bind(file, executable = true) {
    check(files.has(file) && ui.has(file), `unbound browser asset ${file}`);
    if (executable && isScript(file)) executions.add(file);
    if (file.endsWith('.css')) stylesheets.add(file);
  }
  let remoteEntry;
  if (producer) {
    const entry = manifest.metaData?.remoteEntry;
    check(
      ui.has(manifestPath) &&
        typeof entry?.name === 'string' &&
        isScript(entry.name) &&
        typeof entry.path === 'string' &&
        ![entry.name, entry.path].some(
          item => item.startsWith('/') || item.includes(':'),
        ) &&
        (entry.type === undefined || isBrowserContainerType(entry.type)),
      'unbound producer mf-manifest.json or remoteEntry',
    );
    remoteEntry = resolve(
      entry.path !== ''
        ? `${entry.path.replace(/\/$/u, '')}/${entry.name}`
        : entry.name,
      base,
    );
    bind(remoteEntry);
  }
  /** @param {unknown} assets */
  function bindAssets(assets) {
    check(record(assets), 'missing federation assets');
    const scripts = new Set();
    for (const kind of ['js', 'css']) {
      const group = assets[kind];
      if (group === undefined) continue;
      check(record(group), `invalid federation ${kind} assets`);
      for (const field of ['sync', 'async']) {
        const refs = group[field];
        if (refs === undefined) continue;
        check(Array.isArray(refs), `invalid federation ${kind}.${field}`);
        for (const ref of refs) {
          check(typeof ref === 'string', 'invalid federation asset');
          const file = resolve(ref, base);
          check(
            kind === 'js' ? isScript(file) : file.endsWith('.css'),
            `invalid federation ${kind} reference ${ref}`,
          );
          if (kind === 'js') scripts.add(file);
          if (needsScripts || kind === 'css') bind(file);
        }
      }
    }
    return scripts;
  }
  if (manifest !== undefined) {
    for (const remote of manifest.remotes) {
      check(
        record(remote) &&
          ['federationContainerName', 'moduleName', 'alias', 'entry'].every(
            key => typeof remote[key] === 'string' && remote[key].trim(),
          ),
        'invalid browser remote',
      );
      if (remote['assets'] !== undefined) bindAssets(remote['assets']);
    }
    for (const shared of manifest.shared ?? []) bindAssets(shared?.assets);
    const exposed = new Set();
    for (const expose of manifest.exposes) {
      const key = expose?.path;
      check(
        typeof key === 'string' &&
          !exposed.has(key) &&
          (key === '.' ||
            (key.startsWith('./') &&
              key
                .slice(2)
                .split('/')
                .every(
                  (/** @type {string} */ part) =>
                    part && part !== '.' && part !== '..',
                ))),
        'invalid browser expose',
      );
      exposed.add(key);
      const scripts = bindAssets(expose.assets);
      scripts.delete(remoteEntry);
      check(scripts.size, `missing JS for ${key}`);
    }
  }
  const routeModules = new Map();
  const css = new Set();
  if (files.has(routesPath) || marker === undefined || consumer) {
    const { routeAssets } = read(routesPath);
    check(record(routeAssets), 'invalid private routes-manifest.json');
    for (const [name, route] of Object.entries(routeAssets)) {
      check(
        record(route) &&
          Array.isArray(route['assets']) &&
          (route['referenceCssAssets'] === undefined ||
            (Array.isArray(route['referenceCssAssets']) &&
              route['referenceCssAssets'].every(
                ref => typeof ref === 'string' && ref.endsWith('.css'),
              ))),
        'invalid private route assets',
      );
      const scripts = new Set();
      for (const asset of [
        ...(route['referenceCssAssets'] ?? []),
        ...route['assets'],
      ]) {
        check(typeof asset === 'string', 'invalid route asset');
        if (asset.endsWith('.css')) css.add(asset);
        const file = resolve(asset, base);
        if (isScript(file) && !needsScripts) continue;
        bind(file);
        if (isScript(file)) scripts.add(file);
      }
      if (scripts.size > 0) routeModules.set(name, scripts);
    }
    check(
      (marker && !consumer) || routeModules.size,
      'private route manifest does not reference a bound client module',
    );
  }
  const projection = `${browser}mf-route-css.json`;
  if (producer && css.size > 0)
    check(
      isDeepStrictEqual(read(projection), { css: [...css] }),
      'mf-route-css.json differs from private route styles',
    );
  else
    check(
      !fs.existsSync(path.join(root, projection)),
      'unexpected mf-route-css.json',
    );
  for (const document of documents) {
    const from =
      marker?.mode === 'assets-only'
        ? `/${document.logicalPath.slice(browser.length)}`
        : document.urlPath;
    let hydrated = false;
    for (const { reference, executable } of documentReferences(
      fs.readFileSync(path.join(root, document.logicalPath), 'utf8'),
    )) {
      const file = resolve(reference, base, from);
      if (file === undefined) continue;
      bind(file, executable);
      if (
        executable &&
        isScript(file) &&
        (routeModules.size === 0 ||
          routeModules.get(document.entryName)?.has(file) === true ||
          routeModules.get(`async-${document.entryName}`)?.has(file) === true)
      )
        hydrated = true;
    }
    check(
      !document.hydrate || hydrated,
      `missing hydration script for ${document.urlPath}`,
    );
  }
  for (const stylesheet of stylesheets) {
    const cssFile = fs.readFileSync(path.join(root, stylesheet), 'utf8');
    for (const ref of stylesheetReferences(cssFile)) {
      const dependency = resolve(
        ref,
        base,
        `/${stylesheet.slice(browser.length)}`,
      );
      if (dependency !== undefined) bind(dependency, false);
    }
  }
  if (marker !== undefined)
    check(
      isDeepStrictEqual(executions, new Set(marker.clientExecution)),
      'staticDocuments.clientExecution differs from actual browser demand',
    );
  return manifest === undefined ? undefined : manifestPath;
}
