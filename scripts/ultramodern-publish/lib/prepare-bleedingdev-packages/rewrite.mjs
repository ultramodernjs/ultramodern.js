import path from 'node:path';
import fsKit from '../../../lib/fs-kit.js';
import { collectPackageJsonFiles } from '../fs-utils.mjs';
import {
  incorporatedModernCreateSourceName,
  repoRoot,
  ultramodernCreateSourceName,
} from './constants.mjs';

const { readJsonFile } = fsKit;

/**
 * @typedef {{scope:string, prefix:string}} Naming
 * @typedef {Naming & {dependencyVersion:string}} DependencyOptions
 * @typedef {{homepage:string, bugsUrl:string, repositoryUrl:string}} Metadata
 * @typedef {Record<string,unknown>} Fields
 * @typedef {Fields & {name?:string, version?:string, bin?:string|Fields, repository?:string|Fields, publishConfig?:Fields, ultramodern?:Fields, dependencies?:Fields, optionalDependencies?:Fields, devDependencies?:Fields, peerDependencies?:Fields}} PackageJson
 * @typedef {{packageJson:{name:string, version?:unknown}}} SourcePackage
 */

/**
 * @param {string} sourceName
 * @param {Naming} options
 */
function targetPackageName(sourceName, options) {
  const unscopedName = sourceName.split('/').at(-1);
  return `@${options.scope}/${options.prefix}${unscopedName}`;
}

/**
 * @param {string} sourceName
 * @param {DependencyOptions} options
 */
function aliasSpecifier(sourceName, options) {
  return `npm:${targetPackageName(sourceName, options)}@${
    options.dependencyVersion
  }`;
}

/**
 * @param {string} binPath
 */
function normalizeBinPath(binPath) {
  if (binPath.startsWith('./')) {
    return binPath.slice(2);
  }

  return binPath;
}

/**
 * @param {PackageJson} packageJson
 */
function normalizeBin(packageJson) {
  if (typeof packageJson.bin === 'string') {
    packageJson.bin = normalizeBinPath(packageJson.bin);
    return;
  }

  if (packageJson.bin == null || typeof packageJson.bin !== 'object') {
    return;
  }

  for (const binName of Object.keys(packageJson.bin)) {
    const binPath = packageJson.bin[binName];
    if (typeof binPath === 'string') {
      packageJson.bin[binName] = normalizeBinPath(binPath);
    }
  }
}

/**
 * @param {PackageJson} packageJson
 * @param {Metadata} options
 */
function rewritePackageMetadata(packageJson, options) {
  const directory =
    packageJson.repository != null &&
    typeof packageJson.repository === 'object' &&
    typeof packageJson.repository['directory'] === 'string'
      ? packageJson.repository['directory']
      : undefined;

  packageJson['homepage'] = options.homepage;
  packageJson['bugs'] = {
    url: options.bugsUrl,
  };
  packageJson.repository = {
    type: 'git',
    url: options.repositoryUrl,
    ...(directory !== undefined && directory !== '' ? { directory } : {}),
  };
}

/**
 * @param {unknown} value
 * @param {string} packageJsonPath
 * @returns {value is Fields & {name:string, version:string}}
 */
function isPublicModernPackage(value, packageJsonPath) {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Expected a package manifest object');
  }
  if (!('name' in value) || value.name == null) return false;
  if (typeof value.name !== 'string') {
    throw new TypeError('Expected a string package name');
  }
  if (!value.name.startsWith('@modern-js/') ||
      ('private' in value && Boolean(value.private))) return false;
  if (!('version' in value) || typeof value.version !== 'string') {
    throw new Error(`Missing package version in ${packageJsonPath}`);
  }
  return true;
}

/**
 * @param {Naming} options
 */
function collectModernPackages(options) {
  /** @type {string[]} */
  const paths = collectPackageJsonFiles(path.join(repoRoot, 'packages'));
  const allPackages = paths
    .map(packageJsonPath => {
      /** @type {unknown} */
      const packageJson = readJsonFile(packageJsonPath);
      if (!isPublicModernPackage(packageJson, packageJsonPath)) return undefined;
      return {
        packageJsonPath,
        dir: path.dirname(packageJsonPath),
        packageJson,
      };
    })
    .filter(item => item !== undefined)
    .sort((a, b) => a.packageJson.name.localeCompare(b.packageJson.name));

  const packages = allPackages.filter(
    ({ packageJson }) =>
      packageJson.name !== incorporatedModernCreateSourceName,
  );
  if (
    !packages.some(
      ({ packageJson }) => packageJson.name === ultramodernCreateSourceName,
    )
  ) {
    throw new Error(
      `BleedingDev publishing requires ${ultramodernCreateSourceName}; the upstream ${incorporatedModernCreateSourceName} package is only the incorporated Modern.js version anchor.`,
    );
  }

  const sourceNames = new Set(packages.map(item => item.packageJson.name));
  const aliases = Object.fromEntries(
    packages.map(item => [
      item.packageJson.name,
      targetPackageName(item.packageJson.name, options),
    ]),
  );

  return {
    allPackages,
    packages,
    sourceNames,
    aliases,
  };
}

/**
 * @param {{version:string}} options
 * @param {readonly SourcePackage[]} allPackages
 */
function assertReleaseBaseMatchesSource(options, allPackages) {
  const sourcePackage = allPackages.find(
    item => item.packageJson.name === incorporatedModernCreateSourceName,
  );
  const sourceVersion = sourcePackage?.packageJson.version;
  if (
    typeof sourceVersion !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(sourceVersion)
  ) {
    throw new Error(
      'Cannot determine the incorporated Modern.js source version from @modern-js/create.',
    );
  }

  const releaseMatch = /^(\d+\.\d+\.\d+)-ultramodern\.([1-9]\d*)$/.exec(
    options.version,
  );
  if (releaseMatch === null) {
    throw new Error(
      `Release version ${options.version} must use the form ${sourceVersion}-ultramodern.<revision>.`,
    );
  }

  const releaseBase = releaseMatch[1];
  if (releaseBase !== sourceVersion) {
    throw new Error(
      `Release base ${releaseBase} does not match the incorporated Modern.js source version ${sourceVersion}.`,
    );
  }
}

/**
 * @param {{version:string, dependencyVersion:string}} options
 * @param {readonly SourcePackage[]} packages
 * @param {readonly SourcePackage[]} allPackages
 */
function enforceSingleVersionPolicy(options, packages, allPackages) {
  assertReleaseBaseMatchesSource(options, allPackages);

  if (options.dependencyVersion !== options.version) {
    return;
  }

  const selected = new Set(packages.map(item => item.packageJson.name));
  const missing = allPackages
    .map(item => item.packageJson.name)
    .filter(packageName => packageName !== incorporatedModernCreateSourceName)
    .filter(packageName => !selected.has(packageName));

  if (missing.length === 0) {
    return;
  }

  throw new Error(
    [
      `Single-version policy violation for ${options.version}.`,
      'When dependencyVersion equals version, every public @modern-js/* package must be published together so generated projects cannot reference a partially published framework version.',
      'BleedingDev package publishing does not support subset releases.',
      `Missing packages: ${missing.join(', ')}`,
    ].join('\n'),
  );
}

// The rewriter renames dependency KEYS but never the target inside an
// `npm:<name>@<range>` alias specifier. A published package that still aliases
// an upstream @modern-js/* name would point consumers at a name this fork does
// not publish, so the specifier is rejected instead of silently rewritten.
/**
 * @param {unknown} specifier
 * @param {{blockName:string, dependencyName:string, packageName:string}} context
 */
function assertNoModernAliasTarget(
  specifier,
  { blockName, dependencyName, packageName },
) {
  if (
    typeof specifier !== 'string' ||
    !/^npm:@modern-js\//u.test(specifier)
  ) {
    return;
  }

  throw new Error(
    [
      `${packageName} ${blockName}.${dependencyName} uses the alias specifier ${specifier}.`,
      'BleedingDev package rewriting renames dependency keys but never npm: alias targets, so this would publish a dependency on the unpublished upstream name.',
      'Point the alias at a published @bleedingdev/* target (or drop the alias) before releasing.',
    ].join('\n'),
  );
}

/**
 * @param {Fields | undefined} block
 * @param {DependencyOptions} options
 * @param {ReadonlySet<string>} sourceNames
 * @param {{peer?:boolean, optional?:boolean, blockName?:string, packageName?:string}} [context]
 */
function rewriteDependencyBlock(
  block,
  options,
  sourceNames,
  {
    peer = false,
    optional = false,
    blockName = 'dependencies',
    packageName: ownerName = 'package',
  } = {},
) {
  if (block == null) {
    return;
  }

  for (const packageName of Object.keys(block)) {
    assertNoModernAliasTarget(block[packageName], {
      blockName,
      dependencyName: packageName,
      packageName: ownerName,
    });

    if (!packageName.startsWith('@modern-js/')) {
      continue;
    }

    if (!sourceNames.has(packageName) && optional) {
      delete block[packageName];
      continue;
    }

    if (!sourceNames.has(packageName)) {
      if (!String(block[packageName]).startsWith('workspace:')) {
        continue;
      }

      throw new Error(
        `Cannot rewrite unpublished internal dependency ${packageName}`,
      );
    }

    block[packageName] = peer
      ? options.dependencyVersion
      : aliasSpecifier(packageName, options);
  }
}

/**
 * @param {unknown} value
 * @returns {value is Fields}
 */
function isDependencyMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {PackageJson} packageJson
 */
function canonicalizeDependencyMetadata(packageJson) {
  for (const blockName of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
    'peerDependenciesMeta',
  ]) {
    const block = packageJson[blockName];
    if (!isDependencyMap(block)) {
      continue;
    }

    packageJson[blockName] = Object.fromEntries(
      Object.keys(block)
        .sort()
        .map(packageName => [packageName, block[packageName]]),
    );
  }
}

/**
 * @returns {unknown}
 * @param {unknown} exportsValue
 */
function stripModernSourceConditions(exportsValue) {
  if (Array.isArray(exportsValue)) {
    return exportsValue.map(entry => stripModernSourceConditions(entry));
  }
  if (exportsValue !== null && typeof exportsValue === 'object') {
    /** @type {Fields} */
    const next = {};
    for (const [condition, target] of Object.entries(exportsValue)) {
      if (condition === 'modern:source') {
        continue;
      }
      next[condition] = stripModernSourceConditions(target);
    }
    return next;
  }
  return exportsValue;
}

/**
 * @param {PackageJson} packageJson
 * @param {string} sourceName
 * @param {DependencyOptions & Metadata & {version:string}} options
 * @param {ReadonlySet<string>} sourceNames
 */
function rewritePackageJson(packageJson, sourceName, options, sourceNames) {
  packageJson.name = targetPackageName(sourceName, options);
  packageJson.version = options.version;
  rewritePackageMetadata(packageJson, options);
  normalizeBin(packageJson);
  packageJson.publishConfig = {
    ...(packageJson.publishConfig ?? {}),
    access: 'public',
  };
  // Trusted publishing supplies the registry and dist-tag; a tarball that
  // pins either would bypass the workflow's authority (policy: forbidden).
  delete packageJson.publishConfig['registry'];
  delete packageJson.publishConfig['tag'];
  // The in-repo `modern:source` export condition points at src/ files that
  // are not shipped; a published manifest must not advertise them and the
  // exports maps must stay deep-equal for acceptance.
  packageJson['exports'] = stripModernSourceConditions(packageJson['exports']);
  if (packageJson.publishConfig['exports'] !== undefined) {
    packageJson.publishConfig['exports'] = stripModernSourceConditions(
      packageJson.publishConfig['exports'],
    );
  }
  // The published manifest names the canonical package it was renamed from,
  // so installed owners map back to canonical identities without parsing
  // the transport name.
  packageJson.ultramodern = {
    ...(packageJson.ultramodern ?? {}),
    sourceName,
    ...(sourceName === ultramodernCreateSourceName
      ? { frameworkVersion: options.dependencyVersion }
      : {}),
  };

  const ownerName = packageJson.name;
  rewriteDependencyBlock(packageJson.dependencies, options, sourceNames, {
    blockName: 'dependencies',
    packageName: ownerName,
  });
  rewriteDependencyBlock(
    packageJson.optionalDependencies,
    options,
    sourceNames,
    {
      blockName: 'optionalDependencies',
      packageName: ownerName,
    },
  );
  rewriteDependencyBlock(packageJson.devDependencies, options, sourceNames, {
    blockName: 'devDependencies',
    optional: true,
    packageName: ownerName,
  });
  rewriteDependencyBlock(packageJson.peerDependencies, options, sourceNames, {
    blockName: 'peerDependencies',
    peer: true,
    packageName: ownerName,
  });
  // pnpm pack may append resolved workspace dependencies in a different order
  // depending on the preceding install/build state. npm tarballs preserve JSON
  // key order, so canonicalize only dependency maps (where order has no
  // semantics) and deliberately leave condition-sensitive exports untouched.
  canonicalizeDependencyMetadata(packageJson);
}

export {
  collectModernPackages,
  enforceSingleVersionPolicy,
  rewritePackageJson,
  targetPackageName,
};
