import { isDeepStrictEqual } from 'node:util';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_KIND as releaseEnvelopeKind,
  releaseEnvelopePayload,
  MICROVERTICAL_RELEASE_ENVELOPE_SCHEMA_VERSION as releaseEnvelopeSchemaVersion,
  SHELL_RELEASE_ENVELOPE_KIND as shellReleaseEnvelopeKind,
} from '../../../packages/solutions/app-tools-extensions/src/release-envelope/contract.mjs';

/** @typedef {Record<string, unknown>} Fields */
const sourceRevisionPattern = /^(?:[a-f\d]{40}|[a-f\d]{64})$/u;
const exactPackageVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {asserts value is Fields}
 */
function assertRecord(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
}

/**
 * @template {string} K
 * @param {unknown} value
 * @param {K[]} expected
 * @param {string} label
 * @returns {asserts value is Record<K, unknown>}
 */
function assertExactKeys(value, expected, label) {
  assertRecord(value, label);
  if (Reflect.ownKeys(value).some(field => typeof field !== 'string'))
    throw new Error(`${label} contains an unsupported symbol field.`);
  const actual = Object.keys(value).sort();
  const required = [...expected].sort();
  if (
    actual.length !== required.length ||
    actual.some((field, index) => field !== required[index])
  ) {
    throw new Error(`${label} must contain exactly ${required.join(', ')}.`);
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertString(value, label) {
  if (typeof value !== 'string' || value === '' || value.trim() !== value) {
    throw new Error(`${label} must be a non-empty trimmed string.`);
  }
  return value;
}

/**
 * @param {{renderer:unknown,protocolVersion:unknown}} value
 * @param {string} label
 * @returns {asserts value is {renderer:'react'|'solid'|'octane',protocolVersion:1}}
 */
function assertRendererProtocol(value, label) {
  if (
    value.renderer !== 'react' &&
    value.renderer !== 'solid' &&
    value.renderer !== 'octane'
  ) {
    throw new Error(`${label}.renderer must be react, solid, or octane.`);
  }
  if (value.protocolVersion !== 1) {
    throw new Error(`${label}.protocolVersion must be 1.`);
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function rendererIdentity(value, label) {
  assertExactKeys(
    value,
    ['renderer', 'appId', 'entryName', 'protocolVersion', 'buildId'],
    label,
  );
  assertRendererProtocol(value, label);
  return {
    renderer: value.renderer,
    appId: assertString(value.appId, `${label}.appId`),
    entryName: assertString(value.entryName, `${label}.entryName`),
    protocolVersion: value.protocolVersion,
    buildId: assertString(value.buildId, `${label}.buildId`),
  };
}

/** @param {unknown} value @param {string} label @param {boolean} [hydration] */
function packageVersion(value, label, hydration = false) {
  const version = assertString(value, label);
  if (
    !exactPackageVersion.test(version) &&
    !(hydration && /^[1-9]\d*$/u.test(version))
  )
    throw new Error(`${label} must be an exact version.`);
  return version;
}
/** @param {unknown} value @param {string} label @param {boolean} [hydration] */
function rendererPackage(value, label, hydration = false) {
  assertExactKeys(value, ['name', 'version'], label);
  return {
    name: assertString(value.name, `${label}.name`),
    version: packageVersion(value.version, `${label}.version`, hydration),
  };
}
/** @param {unknown} value @param {string} label */
function routerPackage(value, label) {
  assertExactKeys(value, ['name', 'version', 'coreName', 'coreVersion'], label);
  return {
    name: assertString(value.name, `${label}.name`),
    coreName: assertString(value.coreName, `${label}.coreName`),
    version: packageVersion(value.version, `${label}.version`),
    coreVersion: packageVersion(value.coreVersion, `${label}.coreVersion`),
  };
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function rendererProfile(value, label) {
  assertExactKeys(
    value,
    ['renderer', 'protocolVersion', 'compiler', 'hydration', 'router'],
    label,
  );
  assertRendererProtocol(value, label);
  return {
    renderer: value.renderer,
    protocolVersion: value.protocolVersion,
    compiler: rendererPackage(value.compiler, `${label}.compiler`),
    hydration: rendererPackage(value.hydration, `${label}.hydration`, true),
    router: routerPackage(value.router, `${label}.router`),
  };
}

/**
 * @param {unknown} value
 * @param {unknown} expected
 * @param {string} label
 */
function assertSame(value, expected, label) {
  if (!isDeepStrictEqual(value, expected)) {
    throw new Error(`${label} must match the release envelope.`);
  }
}

/**
 * @param {unknown} value
 * @param {string} entryName
 * @param {string} renderer
 * @param {string} label
 */
function routerBindings(value, entryName, renderer, label) {
  assertRecord(value, label);
  if (
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  )
    throw new Error(`${label} must be a plain object.`);
  if (!Object.hasOwn(value, entryName))
    throw new Error(
      `${label} must include the primary rendererIdentity.entryName.`,
    );
  /** @type {Record<string, {owner:string,evidence:string,defaultProvider:ReturnType<typeof provider>,providers:ReturnType<typeof provider>[]}>} */
  const result = {};
  const frameworks = ['react-router', 'tanstack', 'solid', 'octane'];
  /** @param {unknown} input @param {string} location */
  const provider = (input, location) => {
    assertRecord(input, location);
    if (
      Object.getPrototypeOf(input) !== Object.prototype &&
      Object.getPrototypeOf(input) !== null
    )
      throw new Error(`${location} must be a plain object.`);
    assertExactKeys(
      input,
      ['framework', 'name', 'version', 'coreName', 'coreVersion'],
      location,
    );
    if (
      typeof input.framework !== 'string' ||
      !frameworks.includes(input.framework)
    )
      throw new Error(`${location}.framework is invalid.`);
    if (
      !(renderer === 'react'
        ? ['react-router', 'tanstack'].includes(input.framework)
        : input.framework === renderer)
    )
      throw new Error(
        `${location}.framework must belong to the selected renderer.`,
      );
    const { framework, ...identity } = input;
    return {
      framework,
      ...routerPackage(identity, location),
    };
  };
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || key === '__proto__')
      throw new Error(`${label} contains an invalid entry name.`);
    assertString(key, `${label} entry name`);
    const location = `${label}.${key}`;
    /** @type {unknown} */
    const binding = value[key];
    assertRecord(binding, location);
    if (
      Object.getPrototypeOf(binding) !== Object.prototype &&
      Object.getPrototypeOf(binding) !== null
    )
      throw new Error(`${location} must be a plain object.`);
    assertExactKeys(
      binding,
      ['owner', 'evidence', 'defaultProvider', 'providers'],
      location,
    );
    const owner = assertString(binding.owner, `${location}.owner`);
    if (
      typeof binding.evidence !== 'string' ||
      !['owned-default', 'file-routes', 'provider-registry'].includes(
        binding.evidence,
      )
    )
      throw new Error(`${location}.evidence is invalid.`);
    const defaultProvider = provider(
      binding.defaultProvider,
      `${location}.defaultProvider`,
    );
    if (
      !Array.isArray(binding.providers) ||
      binding.providers.length < 1 ||
      binding.providers.length > frameworks.length
    )
      throw new Error(
        `${location}.providers must be a non-empty bounded array.`,
      );
    const providers = binding.providers.map((item, index) =>
      provider(item, `${location}.providers[${index}]`),
    );
    if (
      new Set(providers.map(item => item.framework)).size !== providers.length
    )
      throw new Error(`${location}.providers frameworks must be unique.`);
    if (!providers.some(item => isDeepStrictEqual(item, defaultProvider)))
      throw new Error(
        `${location}.defaultProvider must exactly match a registered provider.`,
      );
    if (binding.evidence === 'provider-registry') {
      if (defaultProvider.framework !== 'react-router')
        throw new Error(
          `${location}.defaultProvider.framework must be react-router for provider-registry evidence.`,
        );
    } else if (providers.length !== 1) {
      throw new Error(
        `${location}.providers must contain only the owned default provider.`,
      );
    }
    result[key] = {
      owner,
      evidence: binding.evidence,
      defaultProvider,
      providers,
    };
  }
  return result;
}

/**
 * @param {unknown} identityValue
 * @param {unknown} profileValue
 * @param {unknown} bindingsValue
 * @param {string} buildMarker
 * @param {string} label
 */
function rendererEvidence(
  identityValue,
  profileValue,
  bindingsValue,
  buildMarker,
  label,
) {
  const identity = rendererIdentity(identityValue, `${label}.rendererIdentity`);
  const profile = rendererProfile(profileValue, `${label}.rendererProfile`);
  if (identity.buildId !== buildMarker) {
    throw new Error(
      `${label}.rendererIdentity.buildId must match the release buildMarker.`,
    );
  }
  if (profile.renderer !== identity.renderer) {
    throw new Error(
      `${label}.rendererProfile.renderer must match rendererIdentity.`,
    );
  }
  return {
    rendererIdentity: identity,
    rendererProfile: profile,
    routerBindings: routerBindings(
      bindingsValue,
      identity.entryName,
      identity.renderer,
      `${label}.routerBindings`,
    ),
  };
}

/** @param {string} value @param {string} label */
function checkSegments(value, label) {
  for (const part of value.split('/')) {
    const decoded = decodeURIComponent(part);
    if (
      decoded === '' ||
      decoded === '.' ||
      decoded === '..' ||
      /[\x00-\x1f/\\:?#*]/u.test(decoded)
    )
      throw new Error(`${label} contains an unsafe path.`);
  }
}

/**
 * @typedef {import('../../../packages/solutions/app-tools-extensions/src/release-envelope/types.js').StaticReleaseDocuments} StaticDocuments
 * @param {StaticDocuments['documents'][number]} document
 * @param {Pick<StaticDocuments, 'mode'|'phase'>} delivery
 */
export function staticDocumentPath(document, { mode, phase }) {
  if (phase === 'build' || mode === 'node') return document.entryPath;
  if (mode === 'worker') return `public/${document.entryPath}`;
  const directory = decodeURIComponent(document.urlPath.slice(1));
  return directory !== '' ? `public/${directory}/index.html` : 'public/index.html';
}

/**
 * Validate the discriminant before allowing the UI/client surface to omit SSR.
 * The final-output readers separately check the private route spec and bytes.
 * @param {unknown} value
 * @param {unknown} target
 * @param {unknown} client
 * @returns {StaticDocuments}
 */
export function staticReleaseDocuments(value, target, client) {
  const label = 'surfaces.staticDocuments';
  assertExactKeys(
    value,
    ['mode', 'phase', 'documents', 'clientExecution', 'producer', 'consumer'],
    label,
  );
  const { mode, phase, producer, consumer } = value;
  if (
    (mode !== 'node' && mode !== 'worker' && mode !== 'assets-only') ||
    (mode === 'node') !== (target === 'node') ||
    (phase !== 'build' && phase !== 'staged') ||
    typeof producer !== 'boolean' ||
    typeof consumer !== 'boolean' ||
    !Array.isArray(client) ||
    !Array.isArray(value.documents) ||
    value.documents.length === 0 ||
    !Array.isArray(value.clientExecution)
  )
    throw new Error(`${label} has an invalid target, mode or declaration.`);
  const ui = new Set(client);
  const inputs = new Set();
  const outputs = new Set();
  let previous = '';
  const documents = value.documents.map(item => {
    assertExactKeys(
      item,
      ['entryName', 'urlPath', 'entryPath', 'hydrate'],
      label,
    );
    const entryName = assertString(item.entryName, `${label}.entryName`);
    const urlPath = assertString(item.urlPath, `${label}.urlPath`);
    const entryPath = assertString(item.entryPath, `${label}.entryPath`);
    if (
      !urlPath.startsWith('/') ||
      urlPath <= previous ||
      !/\.html?$/iu.test(entryPath) ||
      typeof item.hydrate !== 'boolean'
    )
      throw new Error(
        `${label} requires unique sorted URLs, HTML paths and hydration flags.`,
      );
    previous = urlPath;
    if (urlPath !== '/') checkSegments(urlPath.slice(1), label);
    checkSegments(entryPath, label);
    const document = { entryName, urlPath, entryPath, hydrate: item.hydrate };
    const file = staticDocumentPath(document, { mode, phase });
    const input = entryPath.normalize('NFC').toLowerCase();
    const output = file.normalize('NFC').toLowerCase();
    if (inputs.has(input) || outputs.has(output) || !ui.has(file))
      throw new Error(`${label} must bind a distinct UI document at ${file}.`);
    inputs.add(input);
    outputs.add(output);
    return document;
  });
  previous = '';
  const clientExecution = value.clientExecution.map(item => {
    const script = assertString(item, `${label}.clientExecution`);
    checkSegments(script, label);
    if (
      !/\.[cm]?js$/u.test(script) ||
      !ui.has(script) ||
      (previous !== '' && previous.localeCompare(script) >= 0) ||
      (phase === 'staged' &&
        target === 'cloudflare' &&
        !script.startsWith('public/'))
    )
      throw new Error(
        `${label}.clientExecution must bind sorted unique browser modules.`,
      );
    previous = script;
    return script;
  });
  if (
    (producer || consumer || documents.some(item => item.hydrate)) &&
    clientExecution.length === 0
  )
    throw new Error(
      `${label}.clientExecution is required for hydration or federation.`,
    );
  return { mode, phase, producer, consumer, documents, clientExecution };
}

/**
 * @param {unknown} envelope
 * @param {{label?:string,expectedAppId?:string|undefined,expectedRendererIdentity?:unknown,expectedRendererProfile?:unknown}} options
 */
function assertReleaseEnvelopeRendererBinding(
  envelope,
  {
    label = 'release envelope',
    expectedAppId,
    expectedRendererIdentity,
    expectedRendererProfile,
  } = {},
) {
  assertRecord(envelope, label);
  if (
    envelope['schemaVersion'] !== releaseEnvelopeSchemaVersion ||
    (envelope['kind'] !== releaseEnvelopeKind &&
      envelope['kind'] !== shellReleaseEnvelopeKind)
  ) {
    throw new Error(`${label} has an unsupported release envelope schema.`);
  }
  assertExactKeys(
    envelope,
    [
      'schemaVersion',
      'kind',
      'target',
      'identity',
      ...(Object.hasOwn(envelope, 'ui') ? ['ui'] : []),
      'artifacts',
      'surfaces',
      'envelopeDigest',
    ],
    label,
  );
  if (envelope['target'] !== 'node' && envelope['target'] !== 'cloudflare') {
    throw new Error(`${label}.target must be node or cloudflare.`);
  }
  assertExactKeys(
    envelope['identity'],
    ['unitId', 'buildMarker', 'sourceRevision', 'releaseVersion'],
    `${label}.identity`,
  );
  assertString(envelope['identity'].unitId, `${label}.identity.unitId`);
  const sourceRevision = assertString(
    envelope['identity'].sourceRevision,
    `${label}.identity.sourceRevision`,
  );
  assertString(
    envelope['identity'].releaseVersion,
    `${label}.identity.releaseVersion`,
  );
  if (!sourceRevisionPattern.test(sourceRevision)) {
    throw new Error(
      `${label}.identity.sourceRevision must be an exact lowercase Git object ID.`,
    );
  }
  const buildMarker = assertString(
    envelope['identity'].buildMarker,
    `${label}.identity.buildMarker`,
  );
  assertRecord(envelope['surfaces'], `${label}.surfaces`);
  const hasBackendFederation = Object.hasOwn(
    envelope['surfaces'],
    'backendFederation',
  );
  const hasDocuments = Object.hasOwn(envelope['surfaces'], 'staticDocuments');
  assertExactKeys(
    envelope['surfaces'],
    [
      'uiClient',
      'ssr',
      'apiBackend',
      ...(hasBackendFederation ? ['backendFederation'] : []),
      ...(hasDocuments ? ['staticDocuments'] : []),
    ],
    `${label}.surfaces`,
  );
  const surfaces = envelope['surfaces'];
  /** @param {'uiClient'|'ssr'|'apiBackend'} field */
  const hasSurface = field => {
    const files = surfaces[field];
    if (!Array.isArray(files))
      throw new Error(`${label}.surfaces.${field} must be an array.`);
    return files.length > 0;
  };
  const hasUi = hasSurface('uiClient');
  const hasSsr = hasSurface('ssr');
  const hasApi = hasSurface('apiBackend');
  const shellConsumer = envelope['kind'] === shellReleaseEnvelopeKind;
  if (hasDocuments) {
    if (shellConsumer || !hasUi || hasSsr || hasApi || hasBackendFederation)
      throw new Error(
        `${label}.surfaces.staticDocuments requires a UI-only MicroVertical without SSR or backend surfaces.`,
      );
    staticReleaseDocuments(
      surfaces['staticDocuments'],
      envelope['target'],
      surfaces['uiClient'],
    );
  } else if (hasUi !== hasSsr)
    throw new Error(
      `${label} UI/client and SSR surfaces must be declared together.`,
    );
  if (shellConsumer && hasBackendFederation)
    throw new Error(
      `${label} Shell cannot declare a backend federation producer.`,
    );
  if (!shellConsumer && hasApi !== hasBackendFederation)
    throw new Error(
      `${label} API/backend and backend federation surfaces must be declared together.`,
    );
  if (hasBackendFederation)
    assertExactKeys(
      envelope['surfaces']['backendFederation'],
      ['manifest', 'container'],
      `${label}.surfaces.backendFederation`,
    );

  if (shellConsumer && !hasUi)
    throw new Error(`${label} Shell must declare UI/client and SSR surfaces.`);
  if (!hasUi && !hasApi)
    throw new Error(`${label} must declare a UI or API/backend surface.`);
  if (!hasUi) {
    if (Object.hasOwn(envelope, 'ui')) {
      throw new Error(`${label}.ui is forbidden without a UI or SSR surface.`);
    }
    if (
      expectedRendererIdentity !== undefined ||
      expectedRendererProfile !== undefined
    ) {
      throw new Error(
        `${label} has no UI renderer to match the expected renderer.`,
      );
    }
    return undefined;
  }
  assertExactKeys(
    envelope['ui'],
    ['rendererIdentity', 'rendererProfile', 'routerBindings'],
    `${label}.ui`,
  );
  const ui = rendererEvidence(
    envelope['ui'].rendererIdentity,
    envelope['ui'].rendererProfile,
    envelope['ui'].routerBindings,
    buildMarker,
    `${label}.ui`,
  );
  if (
    expectedAppId !== undefined &&
    ui.rendererIdentity.appId !== expectedAppId
  ) {
    throw new Error(
      `${label}.ui.rendererIdentity.appId must match ${expectedAppId}.`,
    );
  }
  if (expectedRendererIdentity !== undefined) {
    assertSame(
      ui.rendererIdentity,
      rendererIdentity(expectedRendererIdentity, 'expectedRendererIdentity'),
      `${label}.ui.rendererIdentity`,
    );
  }
  if (expectedRendererProfile !== undefined) {
    assertSame(
      ui.rendererProfile,
      rendererProfile(expectedRendererProfile, 'expectedRendererProfile'),
      `${label}.ui.rendererProfile`,
    );
  }
  return ui;
}

/**
 * @param {unknown} envelope
 * @param {unknown} artifact
 * @param {{label?:string,expectedAppId?:string|undefined}} options
 */
function assertRendererReleaseArtifactBinding(
  envelope,
  artifact,
  { label = 'immutable build artifact', expectedAppId } = {},
) {
  const ui = assertReleaseEnvelopeRendererBinding(envelope, { expectedAppId });
  assertExactKeys(
    artifact,
    ['schemaVersion', 'kind', 'deliveryUnit', 'surfaces'],
    label,
  );
  if (
    artifact.schemaVersion !== 2 ||
    artifact.kind !== 'ultramodern-build-artifact'
  ) {
    throw new Error(
      `${label} has an unsupported immutable build artifact schema.`,
    );
  }
  const deliveryUnit = artifact.deliveryUnit;
  assertRecord(deliveryUnit, `${label}.deliveryUnit`);
  assertExactKeys(
    artifact.surfaces,
    ['api', ...(ui !== undefined ? ['ui'] : [])],
    `${label}.surfaces`,
  );
  assertRecord(envelope, 'release envelope');
  const identity = envelope['identity'];
  assertRecord(identity, 'release envelope.identity');
  const releaseFields = {
    unitId: identity['unitId'],
    buildMarker: identity['buildMarker'],
    build: identity['buildMarker'],
    sourceRevision: identity['sourceRevision'],
    version: identity['releaseVersion'],
  };
  const api = artifact.surfaces['api'];
  assertRecord(api, `${label}.surfaces.api`);
  /** @type {[string, Fields][]} */
  const markers = [
    ['deliveryUnit', deliveryUnit],
    ['surfaces.api', api],
  ];
  if (ui !== undefined) {
    const marker = artifact.surfaces['ui'];
    assertRecord(marker, `${label}.surfaces.ui`);
    markers.push(['surfaces.ui', marker]);
  }
  for (const [name, marker] of markers) {
    for (const [field, expected] of Object.entries({
      schemaVersion: 1,
      kind: 'microvertical-delivery-unit',
      deployProfile: 'cloudflare-ssr-mf-effect-v1',
    })) {
      if (marker[field] !== expected) {
        throw new Error(
          `${label}.${name}.${field} must be ${JSON.stringify(expected)}.`,
        );
      }
    }
    for (const field of ['appId', 'packageName']) {
      assertString(marker[field], `${label}.${name}.${field}`);
      if (marker[field] !== deliveryUnit[field]) {
        throw new Error(
          `${label}.${name}.${field} must match deliveryUnit.${field}.`,
        );
      }
    }
    for (const [field, expected] of Object.entries(releaseFields)) {
      if (marker[field] !== expected) {
        throw new Error(
          `${label}.${name}.${field} must match the release envelope.`,
        );
      }
    }
    if (
      marker['appId'] !== deliveryUnit['appId'] ||
      (expectedAppId !== undefined && marker['appId'] !== expectedAppId)
    ) {
      throw new Error(`${label}.${name}.appId must match the release appId.`);
    }
    if (
      name.startsWith('surfaces.') &&
      marker['surface'] !== name.slice('surfaces.'.length)
    ) {
      throw new Error(
        `${label}.${name}.surface must match its artifact surface.`,
      );
    }
  }
  for (const field of [
    'rendererIdentity',
    'rendererProfile',
    'routerBindings',
  ]) {
    if (Object.hasOwn(deliveryUnit, field) || Object.hasOwn(api, field)) {
      throw new Error(`${label}.${field} is only allowed on the UI surface.`);
    }
  }
  if (ui === undefined) {
    return undefined;
  }
  const marker = artifact.surfaces['ui'];
  assertRecord(marker, `${label}.surfaces.ui`);
  const artifactUi = rendererEvidence(
    marker['rendererIdentity'],
    marker['rendererProfile'],
    marker['routerBindings'],
    ui.rendererIdentity.buildId,
    `${label}.surfaces.ui`,
  );
  if (
    marker['appId'] !== artifactUi.rendererIdentity.appId ||
    deliveryUnit['appId'] !== artifactUi.rendererIdentity.appId
  ) {
    throw new Error(
      `${label}.surfaces.ui.rendererIdentity.appId must match the artifact appId.`,
    );
  }
  assertSame(artifactUi, ui, `${label}.surfaces.ui renderer evidence`);
  return artifactUi;
}

export {
  assertReleaseEnvelopeRendererBinding,
  assertRendererReleaseArtifactBinding,
  releaseEnvelopePayload,
};
