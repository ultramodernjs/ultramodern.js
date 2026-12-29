const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildProvenanceOwnership, parseNameStatus } = require('./divergence');
const { parseWorkspacePatterns } = require('./workspace-patterns');

/**
 * @typedef {{rootDir: string, args: string[], allowFailure?: boolean}} GitOptions
 * @typedef {{rootDir: string, baseRef: string, upstreamRef: string, headRef?: string | undefined,
 *   runGit: (options: GitOptions) => {stdout: string, status: number | null}}} Options
 * @typedef {{name: string, exports?: unknown, imports?: unknown, main?: unknown,
 *   'modern:source'?: unknown, tsconfig?: unknown, dependencies?: Record<string, unknown>,
 *   devDependencies?: Record<string, unknown>, peerDependencies?: Record<string, unknown>,
 *   optionalDependencies?: Record<string, unknown>}} Manifest
 * @typedef {{file: string, root: string, manifest: Manifest, upstream: boolean}} PackageRecord
 * @typedef {{record: PackageRecord, subpath: string}} Selection
 * @typedef {{typescript?: boolean, seen?: Set<string>}} FileOptions
 * @typedef {{baseUrl?: string, paths?: {values: Record<string, unknown>, directory: string}}} Paths
 * @typedef {{baseUrl?: string | undefined, entries: {pattern: string, targets: unknown, directory: string}[]}} Aliases
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {string} specifier */
const packageName = specifier =>
  specifier.startsWith('@')
    ? specifier.split('/').slice(0, 2).join('/')
    : specifier.split('/', 1).join('');
const sourceExtensions = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.d.ts',
];
/**
 * @param {string} file
 * @param {string} directory
 */
const inDirectory = (file, directory) => file.startsWith(`${directory}/`);

// Import identity only, not a new divergence baseline or an import exemption.
// This package was added upstream after both immutable divergence pins.
const reviewedUpstreamPackage = Object.freeze({
  file: 'packages/toolkit/mcp-apps/package.json',
  name: '@modern-js/mcp-apps',
  commit: 'ce64c5d62541341b66611379e9996c1d5a718ed7',
  blob: '49df628e248f85daeee2ab2fc7ca33a6c15b25be',
});
/**
 * @param {string} type
 * @param {string} content
 */
const gitObjectId = (type, content) =>
  createHash('sha1')
    .update(`${type} ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest('hex');

// Resolve against the measured Git tree, never installed node_modules or the
// runner's resolver. Committed verification must not read worktree metadata.
/** @param {Options} options */
const createImportOwnership = ({
  rootDir,
  baseRef,
  upstreamRef,
  headRef,
  runGit,
}) => {
  const committed = headRef != null && headRef !== '';
  /** @param {string[]} args */
  const list = args =>
    runGit({ rootDir, args }).stdout.split('\0').filter(Boolean);
  /** @type {Map<string,string>} */
  const modes = new Map();
  const files = new Set(
    committed
      ? list(['ls-tree', '-r', '-z', headRef]).map(record => {
          const [metadata, file] = record.split('\t');
          if (metadata === undefined || file === undefined)
            throw new Error('Unexpected truncated git ls-tree output.');
          modes.set(file, metadata.split(' ', 1).join(''));
          return file;
        })
      : list([
          'ls-files',
          '--cached',
          '--others',
          '--exclude-standard',
          '-z',
        ]).filter(file => fs.existsSync(path.join(rootDir, file))),
  );
  /** @param {string} file */
  const assertOrdinary = file => {
    if (
      committed
        ? modes.get(file) !== '100644' && modes.get(file) !== '100755'
        : fs.realpathSync(path.join(rootDir, file)) !==
          path.join(fs.realpathSync(rootDir), file)
    ) {
      throw new Error(
        `Import ownership requires ordinary source and metadata files without symlinks: ${file}`,
      );
    }
  };
  /** @type {Map<string,string>} */
  const cache = new Map();
  /** @param {string} file */
  const readTracked = file => {
    const cached = cache.get(file);
    if (cached !== undefined) return cached;
    assertOrdinary(file);
    const text = committed
      ? runGit({ rootDir, args: ['show', `${headRef}:${file}`] }).stdout
      : fs.readFileSync(path.join(rootDir, file), 'utf8');
    cache.set(file, text);
    return text;
  };
  /** @param {string} file */
  const read = file => (files.has(file) ? readTracked(file) : null);
  /** @type {{ownership: Map<string,string>}} */
  const { ownership } = buildProvenanceOwnership({
    rootDir,
    auditedBaseRef: baseRef,
    upstreamRef,
    pathspec: ['packages'],
  });
  /**
   * @param {string} file
   * @param {Manifest} manifest
   */
  const isReviewedUpstreamPackage = (file, manifest) => {
    const receipt = reviewedUpstreamPackage;
    if (file !== receipt.file || manifest.name !== receipt.name) return false;
    /** @param {string[]} args */
    const proofGit = (args, allowFailure = false) =>
      runGit({
        rootDir,
        args: ['--no-replace-objects', ...args],
        allowFailure,
      });
    const commit = proofGit(['cat-file', 'commit', receipt.commit], true);
    if (commit.status !== 0) return false;
    if (gitObjectId('commit', commit.stdout) !== receipt.commit)
      throw new Error('Reviewed upstream package commit identity mismatch.');
    const grafts = proofGit([
      'rev-parse',
      '--git-path',
      'info/grafts',
    ]).stdout.trim();
    if (fs.existsSync(path.resolve(rootDir, grafts)))
      throw new Error(
        'Reviewed upstream package ancestry cannot use Git grafts.',
      );
    /** @type {[string, string][]} */
    const ancestry = [
      [upstreamRef, receipt.commit],
      [receipt.commit, headRef ?? 'HEAD'],
    ];
    for (const [ancestor, descendant] of ancestry) {
      if (
        proofGit(['merge-base', '--is-ancestor', ancestor, descendant], true)
          .status !== 0
      )
        return false;
    }
    const entry = proofGit([
      'ls-tree',
      '-z',
      receipt.commit,
      '--',
      receipt.file,
    ]).stdout;
    if (entry !== `100644 blob ${receipt.blob}\t${receipt.file}\0`)
      throw new Error('Reviewed upstream package manifest identity mismatch.');
    const content = proofGit(['cat-file', 'blob', receipt.blob]).stdout;
    if (
      gitObjectId('blob', content) !== receipt.blob ||
      JSON.parse(content).name !== receipt.name
    )
      throw new Error('Reviewed upstream package source identity mismatch.');
    return true;
  };
  /**
   * @param {string} from
   * @param {string} [to]
   */
  const projectRenames = (from, to) => {
    const args = ['diff', '--name-status', '-z', '-M', from];
    if (to !== undefined && to !== '') args.push(to);
    args.push('--', 'packages');
    applyRenames(runGit({ rootDir, args }).stdout);
  };
  // A file can be rewritten before it is renamed, leaving no similarity in
  // the aggregate diff. Preserve each observed rename on the target history.
  const history = runGit({
    rootDir,
    args: [
      'log',
      '--format=',
      '--name-status',
      '-z',
      '-M',
      '--diff-filter=R',
      '--reverse',
      '--first-parent',
      '--diff-merges=first-parent',
      `${upstreamRef}..${headRef ?? 'HEAD'}`,
      '--',
      'packages',
    ],
  }).stdout;
  /** @param {string} output */
  const applyRenames = output => {
    /** @type {{status: string, oldPath: string, newPath: string}[]} */
    const records = parseNameStatus(output);
    for (const { status, oldPath, newPath } of records) {
      if (!status.startsWith('R')) continue;
      const owner = ownership.get(oldPath);
      if (owner !== undefined) ownership.set(newPath, owner);
    }
  };
  applyRenames(history);
  projectRenames(upstreamRef, headRef ?? 'HEAD');
  if (!committed) projectRenames('HEAD');

  /** @type {PackageRecord[]} */
  const manifests = [];
  /** @type {Map<string,PackageRecord>} */
  const packages = new Map();
  const manifestFiles = [...files].filter(
    file => file.startsWith('packages/') && file.endsWith('/package.json'),
  );
  const workspaceText = read('pnpm-workspace.yaml');
  const workspacePatterns =
    workspaceText === null
      ? null
      : parseWorkspacePatterns(workspaceText).map(
          /** @param {string} pattern */ pattern => {
            const negative = pattern.startsWith('!');
            const value = negative ? pattern.slice(1) : pattern;
            // pnpm accepts directory globs with ./ prefixes and trailing slashes;
            // matchesGlob compares the normalized directory without those parts.
            return `${negative ? '!' : ''}${value
              .replace(/^(?:\.\/)+/, '')
              .replace(/\/+$/, '')}`;
          },
        );
  for (const file of files) {
    if (!manifestFiles.includes(file)) continue;
    // Nested manifests belong to fixture/application data, not the workspace
    // package registry. Their source remains in the enclosing package scope.
    if (
      workspacePatterns !== null
        ? !workspacePatterns.some(
            pattern =>
              !pattern.startsWith('!') &&
              path.matchesGlob(path.posix.dirname(file), pattern),
          ) ||
          workspacePatterns.some(
            pattern =>
              pattern.startsWith('!') &&
              path.matchesGlob(path.posix.dirname(file), pattern.slice(1)),
          )
        : manifestFiles.some(
            parent =>
              parent !== file && inDirectory(file, path.posix.dirname(parent)),
          )
    )
      continue;
    /** @type {Manifest} */
    const manifest = JSON.parse(readTracked(file));
    if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
      throw new Error(`Package ownership requires a named manifest: ${file}`);
    }
    const record = {
      file,
      root: path.posix.dirname(file),
      manifest,
      upstream:
        ownership.has(file) || isReviewedUpstreamPackage(file, manifest),
    };
    if (packages.has(manifest.name))
      throw new Error(`Ambiguous workspace package identity: ${manifest.name}`);
    packages.set(manifest.name, record);
    manifests.push(record);
  }
  manifests.sort((left, right) => right.root.length - left.root.length);
  /** @param {string} file */
  const packageForFile = file =>
    manifests.find(record => inDirectory(file, record.root));
  /**
   * @param {string} value
   * @param {FileOptions} [options]
   * @returns {string|null}
   */
  const resolveFile = (
    value,
    { typescript = false, seen = new Set() } = {},
  ) => {
    const normalized = path.posix.normalize(value);
    if (normalized.startsWith('../') || path.posix.isAbsolute(normalized))
      return null;
    const candidates = [normalized];
    // TS and ESM sources commonly import the output extension.
    if (/\.(?:js|mjs|cjs)$/.test(normalized)) {
      const stem = normalized.replace(/\.(?:js|mjs|cjs)$/, '');
      candidates.push(...sourceExtensions.map(extension => stem + extension));
    }
    candidates.push(
      ...sourceExtensions.map(extension => normalized + extension),
    );
    let resolved = candidates.find(candidate => files.has(candidate)) ?? null;
    if (
      (resolved === null || resolved === '') &&
      typescript &&
      files.has(`${normalized}/package.json`)
    ) {
      if (seen.has(normalized))
        throw new Error(`Cyclic TypeScript directory target: ${normalized}`);
      seen.add(normalized);
      /** @type {Record<string,unknown>} */
      const metadata = JSON.parse(readTracked(`${normalized}/package.json`));
      for (const field of ['types', 'typings', 'main']) {
        if (!Object.hasOwn(metadata, field)) continue;
        if (typeof metadata[field] !== 'string')
          throw new Error(
            `Malformed TypeScript directory ${field}: ${normalized}`,
          );
        resolved = resolveFile(path.posix.join(normalized, metadata[field]), {
          typescript: true,
          seen: new Set(seen),
        });
        if (resolved !== null && resolved !== '') break;
      }
    }
    resolved ??=
      sourceExtensions
        .map(extension => `${normalized}/index${extension}`)
        .find(candidate => files.has(candidate)) ?? null;
    if (resolved !== null && resolved !== '') assertOrdinary(resolved);
    return resolved;
  };
  /**
   * @param {string} target
   * @param {PackageRecord|undefined} record
   */
  const classify = (target, record) => ({
    target,
    package: record?.manifest.name ?? null,
    // New native helper files inherit their existing package owner. Absence
    // from the source audit alone does not prove a helper is fork policy;
    // source divergence and additive-subsystem review enforce that distinction.
    // An upstream identity moved into a fork package retains its native owner.
    forkOwned: !ownership.has(target) && record?.upstream !== true,
    marker: record?.manifest.name ?? 'fork-owned-source',
  });
  /**
   * @param {unknown} value
   * @returns {string[]}
   */
  const sourceTargets = value => {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(sourceTargets);
    if (value === null || typeof value !== 'object') return [];
    return Object.entries(value)
      .filter(
        ([condition]) =>
          condition !== 'types' || !Object.hasOwn(value, 'modern:source'),
      )
      .flatMap(([, target]) => sourceTargets(target));
  };
  /**
   * @param {unknown} value
   * @returns {string[]}
   */
  const configTargets = value => {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(configTargets);
    if (value === null || typeof value !== 'object') return [];
    for (const [condition, target] of Object.entries(value)) {
      if (['types', 'node', 'require', 'default'].includes(condition)) {
        const targets = configTargets(target);
        if (targets.length > 0) return targets;
      }
    }
    return [];
  };
  /**
   * @param {unknown} exports
   * @param {string} key
   * @param {typeof sourceTargets} [collect]
   */
  const exportTargets = (exports, key, collect = sourceTargets) => {
    if (
      isRecord(exports) &&
      Object.keys(exports).some(key => key.startsWith('.'))
    ) {
      if (Object.hasOwn(exports, key)) return collect(exports[key]);
      const wildcard = Object.keys(exports)
        .filter(candidate => candidate.includes('*'))
        .sort(
          (left, right) =>
            right.split('*', 1).join('').length -
              left.split('*', 1).join('').length || right.length - left.length,
        )
        .find(
          candidate =>
            key.startsWith(candidate.split('*')[0] ?? '') &&
            key.endsWith(candidate.split('*')[1] ?? ''),
        );
      if (wildcard === undefined) return [];
      const [before = '', after = ''] = wildcard.split('*');
      const replacement = key.slice(
        before.length,
        key.length - after.length || undefined,
      );
      return collect(exports[wildcard]).map(target =>
        target.replaceAll('*', replacement),
      );
    }
    return key === '.' ? collect(exports) : [];
  };
  /**
   * @param {string} specifier
   * @param {string} importer
   * @param {Set<string>} [seen]
   * @returns {Selection|null}
   */
  const resolvePackageRecord = (specifier, importer, seen = new Set()) => {
    const name = packageName(specifier);
    if (seen.has(name)) throw new Error(`Cyclic package alias: ${specifier}`);
    seen.add(name);
    const importerPackage = packageForFile(importer);
    const ranges = {
      ...importerPackage?.manifest.devDependencies,
      ...importerPackage?.manifest.peerDependencies,
      ...importerPackage?.manifest.optionalDependencies,
      ...importerPackage?.manifest.dependencies,
    };
    const range = ranges[name];
    const subpath = specifier.slice(name.length);
    let record = packages.get(name);
    if (typeof range === 'string' && importerPackage !== undefined) {
      const alias =
        /^npm:((?:@[a-z\d][a-z\d._~-]*\/)?[a-z\d][a-z\d._~-]*)(?:@[^@\s]*)?$/i.exec(
          range,
        ) ??
        /^workspace:((?:@[a-z\d][a-z\d._~-]*\/)?[a-z\d][a-z\d._~-]*)@[^@\s]*$/i.exec(
          range,
        );
      if (alias !== null)
        return resolvePackageRecord(alias[1] + subpath, importer, seen);
      if (/^(?:file:|link:|workspace:\.)/.test(range)) {
        const directory = path.posix.normalize(
          path.posix.join(
            importerPackage.root,
            range.slice(range.indexOf(':') + 1),
          ),
        );
        record = manifests.find(candidate => candidate.root === directory);
        if (record === undefined)
          throw new Error(
            `Unresolved local package alias: ${specifier} in ${importer}`,
          );
      }
    }
    if (record === undefined) {
      if (typeof range === 'string' && range.startsWith('workspace:'))
        throw new Error(
          `Unresolved workspace package: ${specifier} in ${importer}`,
        );
      return null;
    }
    return { record, subpath };
  };
  /**
   * @param {string} specifier
   * @param {string} importer
   */
  const resolvePackage = (specifier, importer) => {
    const selected = resolvePackageRecord(specifier, importer);
    if (selected === null) return null;
    const { record, subpath } = selected;
    const targets = exportTargets(
      record.manifest.exports,
      subpath !== '' ? `.${subpath}` : '.',
    );
    if (subpath === '') {
      targets.push(...sourceTargets(record.manifest['modern:source']));
      if (record.manifest.exports === undefined)
        targets.push(...sourceTargets(record.manifest.main));
    }
    // Published dist paths map back to their source identities. An explicit
    // source export takes precedence over a conventional src/subpath fallback.
    const candidates = targets.flatMap(target => [
      target,
      target
        .replace(/^\.\/dist\/(?:cjs|esm|esm-node|types)\//, './src/')
        .replace(/\.d\.ts$/, '.ts'),
    ]);
    if (candidates.length === 0)
      candidates.push(
        subpath !== '' ? `./${subpath.slice(1)}` : './src/index',
        subpath !== '' ? `./src/${subpath.slice(1)}` : './src/index',
      );
    const resolved = [
      ...new Set(
        candidates
          .map(target => resolveFile(path.posix.join(record.root, target)))
          .filter(target => target !== null)
          .filter(target => target !== ''),
      ),
    ];
    if (resolved.length === 0) {
      // Package ownership still governs invalid or private deep imports.
      return [classify(record.file, record)];
    }
    return resolved.map(target => classify(target, packageForFile(target)));
  };
  /** @type {Map<string,unknown>} */
  const configs = new Map();
  /** @param {string} file */
  const parseConfig = file => {
    if (configs.has(file)) return configs.get(file);
    const content = read(file);
    if (content === null) return null;
    const { parseSync } = require('@babel/core');
    const ast = parseSync(`const config = ${content}`, {
      babelrc: false,
      configFile: false,
    });
    /**
     * @param {import('@babel/core').types.Node|null|undefined} node
     * @returns {unknown}
     */
    const value = node => {
      if (node == null)
        throw new TypeError("Cannot read properties of null (reading 'type')");
      if (
        node.type === 'StringLiteral' ||
        node.type === 'BooleanLiteral' ||
        node.type === 'NumericLiteral'
      )
        return node.value;
      if (node.type === 'NullLiteral') return null;
      if (node.type === 'ArrayExpression') return node.elements.map(value);
      if (
        node.type !== 'ObjectExpression' ||
        !node.properties.every(
          property => property.type === 'ObjectProperty' && !property.computed,
        )
      ) {
        throw new Error(`Unsupported TypeScript configuration shape: ${file}`);
      }
      return Object.fromEntries(
        node.properties.map(property => [
          'name' in property.key
            ? property.key.name
            : 'value' in property.key
              ? property.key.value
              : undefined,
          value(property.value),
        ]),
      );
    };
    const statement = ast?.program.body[0];
    if (statement?.type !== 'VariableDeclaration')
      throw new Error(`Unsupported TypeScript configuration shape: ${file}`);
    const config = value(statement.declarations[0]?.init);
    configs.set(file, config);
    return config;
  };
  /**
   * @param {string} file
   * @param {Set<string>} [seen]
   * @returns {Paths}
   */
  const pathsFor = (file, seen = new Set()) => {
    if (seen.has(file))
      throw new Error(`Cyclic TypeScript config inheritance: ${file}`);
    seen.add(file);
    const config = parseConfig(file);
    if (!Boolean(config))
      throw new Error(`Unresolved TypeScript configuration: ${file}`);
    const settings = isRecord(config) ? config : {};
    /** @type {Paths} */
    let inherited = {};
    /** @type {unknown[]} */
    const parents = Array.isArray(settings['extends'])
      ? settings['extends']
      : Boolean(settings['extends'])
        ? [settings['extends']]
        : [];
    for (const parent of parents) {
      if (parent === null)
        throw new TypeError(
          "Cannot read properties of null (reading 'startsWith')",
        );
      if (typeof parent !== 'string')
        throw new TypeError('parent.startsWith is not a function');
      let target;
      if (!parent.startsWith('.')) {
        const selected = resolvePackageRecord(parent, file);
        if (selected === null)
          throw new Error(
            `Unsupported external TypeScript configuration: ${parent} in ${file}`,
          );
        const { record, subpath } = selected;
        if (record.manifest.exports !== undefined) {
          const exported = exportTargets(
            record.manifest.exports,
            subpath !== '' ? `.${subpath}` : '.',
            configTargets,
          );
          for (const candidate of exported) {
            if (!candidate.startsWith('./'))
              throw new Error(
                `Malformed TypeScript config exports: ${record.file}`,
              );
            const measured = path.posix.normalize(
              path.posix.join(record.root, candidate),
            );
            if (files.has(measured) && measured.endsWith('.json')) {
              target = measured;
              break;
            }
          }
          if (target === undefined || target === '')
            throw new Error(
              `Unsupported or ambiguous TypeScript config exports: ${parent} in ${file}`,
            );
          inherited = { ...inherited, ...pathsFor(target, new Set(seen)) };
          continue;
        }
        const configured = record.manifest.tsconfig;
        if (
          subpath === '' &&
          configured !== undefined &&
          typeof configured !== 'string'
        )
          throw new Error(
            `Malformed TypeScript package configuration: ${record.file}`,
          );
        target = path.posix.normalize(
          path.posix.join(
            record.root,
            subpath !== ''
              ? subpath.slice(1)
              : typeof configured === 'string'
                ? configured
                : 'tsconfig.json',
          ),
        );
        if (!files.has(target)) target += '.json';
      } else {
        target = path.posix.normalize(
          path.posix.join(path.posix.dirname(file), parent),
        );
        if (!files.has(target)) target += '.json';
      }
      inherited = { ...inherited, ...pathsFor(target, new Set(seen)) };
    }
    const options = isRecord(settings['compilerOptions'])
      ? settings['compilerOptions']
      : {};
    // TS inherits baseUrl and paths independently. Keep the directory of the
    // paths declaration for the no-baseUrl case; any effective inherited or
    // overridden baseUrl applies to the final paths, wherever they were declared.
    if (Object.hasOwn(options, 'baseUrl')) {
      if (typeof options['baseUrl'] !== 'string')
        throw new Error(`Malformed TypeScript baseUrl: ${file}`);
      inherited.baseUrl = path.posix.join(
        path.posix.dirname(file),
        options['baseUrl'],
      );
    }
    if (Object.hasOwn(options, 'paths')) {
      if (!isRecord(options['paths']))
        throw new Error(`Malformed TypeScript paths: ${file}`);
      inherited.paths = {
        values: options['paths'],
        directory: path.posix.dirname(file),
      };
    }
    return inherited;
  };
  /** @type {Map<string,Aliases>} */
  const aliases = new Map();
  /**
   * @param {string} importer
   * @returns {Aliases}
   */
  const pathsForImporter = importer => {
    let directory = path.posix.dirname(importer);
    while (true) {
      const file = `${directory === '.' ? '' : `${directory}/`}tsconfig.json`;
      if (files.has(file)) {
        const cached = aliases.get(file);
        if (cached !== undefined) return cached;
        const options = pathsFor(file);
        const { paths } = options;
        const result = {
          baseUrl: options.baseUrl,
          entries:
            paths === undefined
              ? []
              : Object.entries(paths.values).map(([pattern, targets]) => ({
                  pattern,
                  targets,
                  directory: options.baseUrl ?? paths.directory,
                })),
        };
        aliases.set(file, result);
        return result;
      }
      if (directory === '.') return { entries: [] };
      directory = path.posix.dirname(directory);
    }
  };
  /**
   * @param {string} specifier
   * @param {string} importer
   * @param {Set<string>} [seenImports]
   * @returns {ReturnType<typeof classify>[]}
   */
  const resolve = (specifier, importer, seenImports = new Set()) => {
    if (specifier.startsWith('.')) {
      const target = resolveFile(
        path.posix.join(path.posix.dirname(importer), specifier),
        { typescript: /\.(?:ts|tsx|mts|cts)$/.test(importer) },
      );
      return target !== null && target !== ''
        ? [classify(target, packageForFile(target))]
        : [];
    }
    const config = pathsForImporter(importer);
    for (const { pattern, targets, directory } of config.entries.sort(
      (left, right) =>
        Number(left.pattern.includes('*')) -
          Number(right.pattern.includes('*')) ||
        right.pattern.split('*', 1).join('').length -
          left.pattern.split('*', 1).join('').length,
    )) {
      const [before = '', after = ''] = pattern.split('*');
      if (
        pattern.includes('*')
          ? !specifier.startsWith(before) || !specifier.endsWith(after)
          : specifier !== pattern
      )
        continue;
      if (
        !Array.isArray(targets) ||
        targets.some(target => typeof target !== 'string')
      )
        throw new Error(`Malformed TypeScript path alias in ${importer}`);
      const replacement = specifier.slice(
        before.length,
        specifier.length - after.length || undefined,
      );
      for (const target of targets) {
        const resolved = resolveFile(
          path.posix.join(directory, target.replaceAll('*', replacement)),
          { typescript: true },
        );
        if (resolved !== null && resolved !== '')
          return [classify(resolved, packageForFile(resolved))];
      }
      throw new Error(
        `Unresolved TypeScript path alias: ${specifier} in ${importer}`,
      );
    }
    if (config.baseUrl !== undefined) {
      const target = resolveFile(path.posix.join(config.baseUrl, specifier), {
        typescript: true,
      });
      if (target !== null && target !== '')
        return [classify(target, packageForFile(target))];
    }
    if (specifier.startsWith('#')) {
      const record = packageForFile(importer);
      const key = `${record?.root}\0${specifier}`;
      if (seenImports.has(key))
        throw new Error(
          `Cyclic package imports alias: ${specifier} in ${importer}`,
        );
      seenImports.add(key);
      const imports = record?.manifest.imports;
      if (record === undefined || !isRecord(imports))
        throw new Error(
          `Unresolved package imports alias: ${specifier} in ${importer}`,
        );
      let mapping = imports[specifier];
      if (mapping === undefined) {
        const pattern = Object.keys(imports)
          .filter(pattern => pattern.includes('*'))
          .sort(
            (left, right) =>
              right.split('*', 1).join('').length -
                left.split('*', 1).join('').length ||
              right.length - left.length,
          )
          .find(
            pattern =>
              specifier.startsWith(pattern.split('*')[0] ?? '') &&
              specifier.endsWith(pattern.split('*')[1] ?? ''),
          );
        if (pattern !== undefined) {
          const [before = '', after = ''] = pattern.split('*');
          const replacement = specifier.slice(
            before.length,
            specifier.length - after.length || undefined,
          );
          mapping = sourceTargets(imports[pattern]).map(target =>
            target.replaceAll('*', replacement),
          );
        }
      }
      const targets = sourceTargets(mapping);
      if (targets.length === 0)
        throw new Error(
          `Unresolved package imports alias: ${specifier} in ${importer}`,
        );
      return targets.flatMap(target => {
        if (target.startsWith('./')) {
          const file = resolveFile(path.posix.join(record.root, target));
          if (file === null || file === '')
            throw new Error(
              `Unresolved local package imports target: ${target} in ${importer}`,
            );
          return [classify(file, packageForFile(file))];
        }
        if (target.startsWith('#'))
          return resolve(target, importer, new Set(seenImports));
        if (target.startsWith('.') || path.posix.isAbsolute(target))
          throw new Error(`Malformed package imports target: ${target}`);
        return resolvePackage(target, importer) ?? [];
      });
    }
    return resolvePackage(specifier, importer) ?? [];
  };
  return { files, read, ownership, packageForFile, resolve };
};

module.exports = { createImportOwnership, packageName };
