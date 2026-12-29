/**
 * Upstream-file divergence guard.
 *
 * The cumulative allowlist keeps one immutable audited identity base and one
 * reviewed upstream provenance commit over one recorded repository-root scope.
 * Verification never accepts caller-selected source identities or a scope
 * subset: the validated allowlist and exact built-in pins are the contract.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DIVERGENCE_SCHEMA_VERSION = 2;
const DIVERGENCE_FILE_PATTERN = /^packages\//;
/**
 * Fixed upstream v3.8.2 mainline release commit. The v3.8.2 tag points to a
 * patch-equivalent commit on a side branch and is not an ancestor of HEAD, so
 * the tag must never be substituted for this audited base.
 */
const DEFAULT_DIVERGENCE_BASE_REF = 'eded841256a7cffdaa622e3889fc83407debd3e4';
/**
 * Reviewed upstream source incorporated after the immutable audit point.
 * Exact bytes from this commit are resolution (1), already upstream; fork
 * divergence is measured only on top of this provenance.
 */
const DEFAULT_UPSTREAM_PROVENANCE_REF =
  '2f4d9c4559e26209a0d77f02c6757f29fe3699a2';
const DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH =
  'scripts/ultramodern-boundary-check/divergence-allowlist.json';
const DEFAULT_DIVERGENCE_ALLOWLIST_PATH = path.join(
  __dirname,
  'divergence-allowlist.json',
);
const DEFAULT_PATHSPEC = Object.freeze(['packages']);
const FORK_OWNED_PACKAGE_ROOTS = Object.freeze([
  'packages/cli/plugin-bff-build-extensions',
  'packages/cli/plugin-bff-extensions',
  'packages/document/ultramodern-preset',
  'packages/runtime/boundary-debugger',
  'packages/runtime/federation-runtime',
  'packages/runtime/i18n-extensions',
  'packages/runtime/i18n-integration',
  'packages/runtime/plugin-tanstack',
  'packages/runtime/renderer-core',
  'packages/runtime/renderer-extensions',
  'packages/runtime/renderer-octane',
  'packages/runtime/renderer-solid',
  'packages/runtime/runtime-extensions',
  'packages/server/bff-effect',
  'packages/server/runtime-extensions',
  'packages/sidecar',
  'packages/solutions/app-tools-extensions',
  'packages/solutions/ultramodern-app-tools',
  'packages/toolkit/backend-federation-contracts',
  'packages/toolkit/code-tools',
  'packages/toolkit/surface-resolution',
  'packages/toolkit/ultramodern-create',
  'packages/toolkit/ultramodern-sandpack-profile',
]);
const DIVERGENCE_LEDGER_REPO_PATH = 'FORK-DIVERGENCE.md';
const ALLOWED_LEDGER_DISPOSITIONS = new Set([
  'upstream-PR',
  'extension-point',
  'inline-patch',
  'capped-patch', // Historical ledgers used this token before the numeric cap was removed.
  'fixed-in-fork',
  'keep-deleted',
  'keep-[F]',
  'keep-[M]',
  'revert',
  'fix',
  'owner-decision',
]);
const MAX_DIVERGENCE_REPORT_ENTRIES = 20;
const GIT_MAX_BUFFER_BYTES = 512 * 1024 * 1024;
const TWO_BUCKET_RULE = [
  'Every change to an upstream-owned file must use an accepted resolution:',
  '  1. upstream PR - send the change to web-infra-dev/modern.js instead;',
  '  2. extension point - move the behaviour into fork-owned code behind a',
  '     plugin/hook/config seam so the upstream file stops changing.',
  '  3. fork patch - retain the change with a matching FORK-DIVERGENCE.md',
  '     entry explaining why the other resolutions do not apply.',
];

/**
 * @typedef {{hunks:number, changedLines:number}} Metric
 * @typedef {Metric & {file:string}} Budget
 * @typedef {Budget & {addedLines:number, removedLines:number}} Measurement
 * @typedef {{oldPath:string|null,newPath:string|null,added:boolean,deleted:boolean,binary:boolean,hunks:number,addedLines:number,removedLines:number}} Patch
 * @typedef {{rootDir:string,args:string[],maxBuffer?:number}} GitRequest
 * @typedef {{rootDir:string,mergeBaseRef:string,headRef:string}} RangeRefs
 * @typedef {{rootDir:string,auditedBaseRef:string,upstreamRef:string,pathspec:readonly string[]}} Provenance
 * @typedef {{rootDir?:string,baseRef?:string|undefined,upstreamRef?:string|undefined,headRef?:string|undefined,pathspec?:readonly string[]|undefined,allowlistPath?:string|undefined}} RunOptions
 * @typedef {{expectedBaseRef?:string|undefined,expectedUpstreamRef?:string|undefined}} Pins
 * @typedef {{schemaVersion:number,baseRef:string,upstreamRef?:string,pathspec:readonly string[],migrationGoal:string,totalFiles:number,totalHunks:number,totalChangedLines:number,files:readonly Budget[]}} Snapshot
 * @typedef {{baseAllowlist:Snapshot|null,headAllowlist:Snapshot}} Transition
 * @typedef {{file:string,budgetHunks:number,budgetChangedLines:number,measuredHunks:number,measuredChangedLines:number}} Delta
 * @typedef {Delta & {reason:string}} Growth
 * @typedef {{path:string,owner:string,reason:string,disposition:string,problems:string[]}} Evidence
 * @typedef {Evidence & {raw:string,key:string}} EvidenceRow
 */

/** @param {string} left @param {string} right */
const lexicalCompare = (left, right) => left.localeCompare(right, 'en');
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isPlainObject = value =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
/** @param {readonly string[]} left @param {readonly string[]} right */
const arraysEqual = (left, right) =>
  left.length === right.length &&
  left.every((entry, index) => entry === right[index]);
/** @param {string} file @param {string} scope */
const pathIsInScope = (file, scope) =>
  file === scope || file.startsWith(`${scope}/`);

// Reuse completed immutable Git evidence only during one synchronous operation.
// Refs, allowlist validation, measurements and ledger decisions remain fresh.
// As with a measurement itself, the repository's graph interpretation (shallow
// boundaries, replacements and grafts) must remain stable during the operation.
/** @type {{ancestry:Set<string>,postProvenanceHistory:Map<string,boolean>,postProvenanceAdditions:Map<string,Set<string>>}|null} */
let activeDivergenceOperation = null;
/** @template T @param {() => T} operation */
const runDivergenceOperation = operation => {
  const previous = activeDivergenceOperation;
  activeDivergenceOperation ??= {
    ancestry: new Set(),
    postProvenanceHistory: new Map(),
    postProvenanceAdditions: new Map(),
  };
  try {
    const result = operation();
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      throw new Error('Divergence operations must be synchronous.');
    }
    return result;
  } finally {
    activeDivergenceOperation = previous;
  }
};
/** @template {unknown[]} Args @template T @param {(...args:Args) => T} operation @returns {(...args:Args) => T} */
const operationEntry =
  operation =>
  (...args) =>
    runDivergenceOperation(() => operation(...args));

const sanitizedGitEnv = () => {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) {
      env[key] = value;
    }
  }
  env['LC_ALL'] = 'C';
  return env;
};

/** @overload @param {GitRequest & {allowFailure?:false}} options @returns {string} */
/** @overload @param {GitRequest & {allowFailure:true}} options @returns {string|null} */
/** @param {GitRequest & {allowFailure?:boolean}} options */
function runGit({
  rootDir,
  args,
  allowFailure = false,
  maxBuffer = GIT_MAX_BUFFER_BYTES,
}) {
  // Paths from recorded identities must never become Git wildcard pathspecs.
  // Apply this to every Git query, including post-provenance history checks.
  const result = spawnSync('git', ['--literal-pathspecs', ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
    maxBuffer,
    stdio: 'pipe',
  });

  if (result.error !== undefined) {
    throw new Error(`git ${args.join(' ')} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (allowFailure) {
      return null;
    }
    const stderr = (result.stderr || '').trim();
    throw new Error(
      `git ${args.join(' ')} failed${stderr !== '' ? `: ${stderr}` : ''}`,
    );
  }
  return result.stdout || '';
}

/** @param {Set<string>} baseTreeSet */
const resolveForkOwnedPackageRoots = baseTreeSet =>
  FORK_OWNED_PACKAGE_ROOTS.filter(
    root => !baseTreeSet.has(`${root}/package.json`),
  );

/** @template T @param {T[]} entries */
const sampleDivergenceEntries = entries => {
  if (entries.length <= MAX_DIVERGENCE_REPORT_ENTRIES) {
    return entries;
  }
  const leadingCount = Math.floor((MAX_DIVERGENCE_REPORT_ENTRIES - 1) / 2);
  const middle = Math.floor((entries.length - 1) / 2);
  const trailingCount = MAX_DIVERGENCE_REPORT_ENTRIES - leadingCount - 1;
  return [
    ...entries.slice(0, leadingCount),
    ...entries.slice(middle, middle + 1),
    ...entries.slice(-trailingCount),
  ];
};

/** @param {string} value */
const canonicalFsPath = value => {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
};

const resolveRepositoryTopLevel = ({
  rootDir = process.cwd(),
  requireTopLevel = true,
} = {}) => {
  const requested = canonicalFsPath(rootDir);
  const output = runGit({
    rootDir: requested,
    args: ['rev-parse', '--show-toplevel'],
  }).trim();
  const topLevel = canonicalFsPath(output);

  if (requireTopLevel && requested !== topLevel) {
    throw new Error(
      `Divergence verification must run from the repository top level ${topLevel}; received nested root ${requested}.`,
    );
  }
  return topLevel;
};

/** @param {{rootDir:string,ref:unknown}} options */
const resolveCommitSha = ({ rootDir, ref }) => {
  if (typeof ref !== 'string' || ref.length === 0) {
    return null;
  }
  const output = runGit({
    rootDir,
    args: ['rev-parse', '--verify', `${ref}^{commit}`],
    allowFailure: true,
  });
  const sha = output?.trim();
  return sha === undefined || sha === '' ? null : sha;
};

/** @param {{rootDir:string,ref:unknown,label:string}} options */
const resolveRequiredCommitSha = ({ rootDir, ref, label }) => {
  const resolved = resolveCommitSha({ rootDir, ref });
  if (resolved === null) {
    throw new Error(`${label} ${String(ref)} does not resolve to a commit.`);
  }
  return resolved;
};

/** @param {{rootDir:string,ancestorRef:string,descendantRef:string,label:string}} options */
const assertAncestor = ({ rootDir, ancestorRef, descendantRef, label }) => {
  const evidence = activeDivergenceOperation;
  const key =
    evidence !== null &&
    /^[0-9a-f]{40}$/.test(ancestorRef) &&
    /^[0-9a-f]{40}$/.test(descendantRef)
      ? JSON.stringify([canonicalFsPath(rootDir), ancestorRef, descendantRef])
      : null;
  if (key !== null && evidence !== null && evidence.ancestry.has(key)) return;
  const result = runGit({
    rootDir,
    args: ['merge-base', '--is-ancestor', ancestorRef, descendantRef],
    allowFailure: true,
  });
  if (result === null) {
    throw new Error(
      `${label}: ${ancestorRef} is not an ancestor of ${descendantRef}.`,
    );
  }
  if (key !== null && evidence !== null) evidence.ancestry.add(key);
};

/** @param {string} rootDir */
const getCanonicalDivergenceAllowlistPath = rootDir =>
  path.join(rootDir, ...DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH.split('/'));

/** @param {unknown} value @param {string} label */
const validateCanonicalRepoPath = (value, label) => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  if (value.includes('\\')) {
    throw new Error(`${label} must use POSIX separators: ${value}`);
  }
  // Brackets are valid in concrete tracked identities (for example [lang]).
  // Identity membership is checked exactly; caller scopes remain stricter below.
  if (value.startsWith(':') || /[*?]/.test(value)) {
    throw new Error(`${label} must be a literal repository path: ${value}`);
  }
  if (path.posix.isAbsolute(value) || path.posix.normalize(value) !== value) {
    throw new Error(`${label} is not a canonical repository path: ${value}`);
  }
  const segments = value.split('/');
  if (
    segments.some(
      segment => segment.length === 0 || segment === '.' || segment === '..',
    )
  ) {
    throw new Error(`${label} is not a canonical repository path: ${value}`);
  }
  return value;
};

/** @param {unknown} pathspec */
const validatePathspec = (pathspec, { label = 'Divergence pathspec' } = {}) => {
  if (!Array.isArray(pathspec) || pathspec.length === 0) {
    throw new Error(`${label} must be a non-empty array.`);
  }

  const validated = pathspec.map((entry, index) => {
    const entryLabel = `${label}[${String(index)}]`;
    const file = validateCanonicalRepoPath(entry, entryLabel);
    if (file.includes('[')) {
      throw new Error(
        `${entryLabel} must be a literal repository path: ${file}`,
      );
    }
    return file;
  });
  const seen = new Set();
  let previous;
  for (const [index, entry] of validated.entries()) {
    if (seen.has(entry)) {
      throw new Error(`${label} contains duplicate path ${entry}.`);
    }
    seen.add(entry);
    if (
      index > 0 &&
      (previous === undefined || lexicalCompare(previous, entry) >= 0)
    ) {
      throw new Error(`${label} must be uniquely sorted in lexical order.`);
    }
    previous = entry;
  }

  for (const [outer, left] of validated.entries()) {
    for (const right of validated.slice(outer + 1)) {
      if (pathIsInScope(right, left) || pathIsInScope(left, right)) {
        throw new Error(
          `${label} contains redundant overlapping paths ${left} and ${right}.`,
        );
      }
    }
  }

  return validated;
};

/** @param {{rootDir:string,baseRef:string,pathspec:readonly string[]}} options */
const listTreePaths = ({ rootDir, baseRef, pathspec }) => {
  const output = runGit({
    rootDir,
    args: ['ls-tree', '-r', '-z', '--name-only', baseRef, '--', ...pathspec],
  });
  return output.split('\0').filter(Boolean);
};

// A file present at the target but absent from every boundary commit of
// upstream..target must have been added inside that range, so its history is
// proven without walking the range once per file. A file outside this set is
// undecided, never rejected: callers must still query its exact history.
/** @param {{rootDir:string,upstreamRef:string,targetRef:string,pathspec:readonly string[]}} options */
const listPostProvenanceAdditions = ({
  rootDir,
  upstreamRef,
  targetRef,
  pathspec,
}) => {
  const evidence = activeDivergenceOperation;
  const key = JSON.stringify([rootDir, upstreamRef, targetRef, pathspec]);
  const known = evidence?.postProvenanceAdditions.get(key);
  if (known !== undefined) return known;
  const additions = new Set(
    listTreePaths({ rootDir, baseRef: targetRef, pathspec }),
  );
  const boundaryCommits = runGit({
    rootDir,
    args: ['rev-list', '--boundary', `${upstreamRef}..${targetRef}`],
  })
    .split('\n')
    .filter(line => line.startsWith('-'))
    .map(line => line.slice(1));
  for (const commit of new Set([upstreamRef, ...boundaryCommits])) {
    for (const file of listTreePaths({ rootDir, baseRef: commit, pathspec })) {
      additions.delete(file);
    }
  }
  evidence?.postProvenanceAdditions.set(key, additions);
  return additions;
};

/** @param {{value:object,expected:string[],label:string}} options */
const assertExactKeys = ({ value, expected, label }) => {
  const actual = Object.keys(value).sort(lexicalCompare);
  const sortedExpected = [...expected].sort(lexicalCompare);
  if (!arraysEqual(actual, sortedExpected)) {
    throw new Error(
      `${label} has unsupported keys; expected ${sortedExpected.join(', ')}, received ${actual.join(', ')}.`,
    );
  }
};

/** @param {unknown} value @param {string} label */
const assertSafeBudget = (value, label) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a finite nonnegative safe integer.`);
  }
  return value;
};

/** @param {unknown} input @param {string} source @returns {unknown} */
const parseAllowlistInput = (input, source) => {
  if (typeof input !== 'string') {
    return input;
  }
  try {
    return JSON.parse(input);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new Error(`Invalid JSON in ${source}: ${error.message}`);
  }
};

/** @overload @param {unknown} input @param {{rootDir?:string,source?:string,identityRef?:string,allowLegacyProvenance?:false}} [options] @returns {Snapshot & {upstreamRef:string}} */
/** @overload @param {unknown} input @param {{rootDir?:string,source?:string,identityRef?:string,allowLegacyProvenance?:boolean}} [options] @returns {Snapshot} */
/** @param {unknown} input @returns {Snapshot} */
function validateDivergenceAllowlist(
  input,
  {
    rootDir = process.cwd(),
    source = 'divergence allowlist',
    allowLegacyProvenance = false,
    identityRef = 'HEAD',
  } = {},
) {
  const repositoryRoot = resolveRepositoryTopLevel({ rootDir });
  const allowlist = parseAllowlistInput(input, source);
  if (!isPlainObject(allowlist)) {
    throw new Error(`${source} must contain a JSON object.`);
  }

  const schemaVersion = allowlist['schemaVersion'];
  const legacyProvenance = allowLegacyProvenance && schemaVersion === 1;
  assertExactKeys({
    value: allowlist,
    expected: [
      'schemaVersion',
      'baseRef',
      ...(legacyProvenance ? [] : ['upstreamRef']),
      'pathspec',
      'migrationGoal',
      'totalFiles',
      'totalHunks',
      'totalChangedLines',
      'files',
    ],
    label: source,
  });

  if (schemaVersion !== DIVERGENCE_SCHEMA_VERSION && !legacyProvenance) {
    throw new Error(
      `Unsupported divergence allowlist schemaVersion ${String(schemaVersion)}; expected ${String(DIVERGENCE_SCHEMA_VERSION)}.`,
    );
  }
  if (!/^[0-9a-f]{40}$/.test(String(allowlist['baseRef']))) {
    throw new Error(
      `${source} baseRef must be a full lowercase 40-hex commit OID.`,
    );
  }
  const resolvedBase = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: allowlist['baseRef'],
    label: `${source} baseRef`,
  });
  if (resolvedBase !== allowlist['baseRef']) {
    throw new Error(`${source} baseRef must record the resolved commit OID.`);
  }
  const upstreamRef = legacyProvenance
    ? allowlist['baseRef']
    : allowlist['upstreamRef'];
  if (!/^[0-9a-f]{40}$/.test(String(upstreamRef))) {
    throw new Error(
      `${source} upstreamRef must be a full lowercase 40-hex commit OID.`,
    );
  }
  const resolvedUpstream = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: upstreamRef,
    label: `${source} upstreamRef`,
  });
  if (resolvedUpstream !== upstreamRef) {
    throw new Error(
      `${source} upstreamRef must record the resolved commit OID.`,
    );
  }
  assertAncestor({
    rootDir: repositoryRoot,
    ancestorRef: resolvedBase,
    descendantRef: resolvedUpstream,
    label: `${source} provenance ancestry mismatch`,
  });
  if (
    typeof allowlist['migrationGoal'] !== 'string' ||
    allowlist['migrationGoal'].trim().length === 0
  ) {
    throw new Error(`${source} migrationGoal must be a non-empty string.`);
  }

  const pathspec = validatePathspec(allowlist['pathspec'], {
    label: `${source} pathspec`,
  });
  const baseTreePaths = listTreePaths({
    rootDir: repositoryRoot,
    baseRef: resolvedBase,
    pathspec,
  });
  const upstreamTreePaths = listTreePaths({
    rootDir: repositoryRoot,
    baseRef: resolvedUpstream,
    pathspec,
  });
  const { ownership: provenanceOwnership } = buildProvenanceOwnership({
    rootDir: repositoryRoot,
    auditedBaseRef: resolvedBase,
    upstreamRef: resolvedUpstream,
    pathspec,
  });
  const canonicalIdentities = new Set(provenanceOwnership.values());
  const forkOwnedPackageRoots = resolveForkOwnedPackageRoots(
    new Set(upstreamTreePaths),
  );
  /** @type {string|undefined} */
  let resolvedIdentityRef;
  /** @param {string} file */
  const hasPostProvenanceHistory = file => {
    resolvedIdentityRef ??= resolveRequiredCommitSha({
      rootDir: repositoryRoot,
      ref: identityRef,
      label: `${source} identity target`,
    });
    assertAncestor({
      rootDir: repositoryRoot,
      ancestorRef: resolvedUpstream,
      descendantRef: resolvedIdentityRef,
      label: `${source} identity target does not incorporate reviewed provenance`,
    });
    if (
      listPostProvenanceAdditions({
        rootDir: repositoryRoot,
        upstreamRef: resolvedUpstream,
        targetRef: resolvedIdentityRef,
        pathspec,
      }).has(file)
    ) {
      return true;
    }
    // Even literal Git paths can select a directory: require the exact file,
    // retaining historical identities after deletion or rename.
    const evidence = activeDivergenceOperation;
    const key = JSON.stringify([
      repositoryRoot,
      resolvedUpstream,
      resolvedIdentityRef,
      file,
    ]);
    const cached = evidence?.postProvenanceHistory.get(key);
    if (cached !== undefined) return cached;
    const hasHistory = runGit({
      rootDir: repositoryRoot,
      args: [
        'log',
        '--format=',
        '--name-only',
        '-z',
        '-m',
        '--no-renames',
        `${resolvedUpstream}..${resolvedIdentityRef}`,
        '--',
        file,
      ],
    })
      .split('\0')
      .includes(file);
    evidence?.postProvenanceHistory.set(key, hasHistory);
    return hasHistory;
  };
  for (const scope of pathspec) {
    if (!baseTreePaths.some(file => pathIsInScope(file, scope))) {
      throw new Error(
        `${source} pathspec entry ${scope} does not match that exact case in the audited base tree.`,
      );
    }
    if (!upstreamTreePaths.some(file => pathIsInScope(file, scope))) {
      throw new Error(
        `${source} pathspec entry ${scope} does not match that exact case in the reviewed upstream tree.`,
      );
    }
  }

  if (!Array.isArray(allowlist['files'])) {
    throw new Error(`${source} files must be an array.`);
  }
  const files = [];
  const seenFiles = new Set();
  for (let index = 0; index < allowlist['files'].length; index += 1) {
    const entry = allowlist['files'][index];
    const label = `${source} files[${String(index)}]`;
    if (!isPlainObject(entry)) {
      throw new Error(`${label} must be an object.`);
    }
    assertExactKeys({
      value: entry,
      expected: ['file', 'hunks', 'changedLines'],
      label,
    });
    const file = validateCanonicalRepoPath(entry['file'], `${label}['file']`);
    if (seenFiles.has(file)) {
      throw new Error(`${source} contains duplicate file entry ${file}.`);
    }
    const previous = files.at(-1);
    if (previous !== undefined && lexicalCompare(previous.file, file) >= 0) {
      throw new Error(
        `${source} files must be uniquely sorted in lexical order.`,
      );
    }
    if (!pathspec.some(scope => pathIsInScope(file, scope))) {
      throw new Error(
        `${source} file ${file} is outside the recorded pathspec.`,
      );
    }
    if (
      !canonicalIdentities.has(file) &&
      (forkOwnedPackageRoots.some(root => pathIsInScope(file, root)) ||
        !hasPostProvenanceHistory(file))
    ) {
      throw new Error(
        `${source} file ${file} is neither a canonical reviewed-upstream identity nor a governed post-provenance production path derived from audited base ${resolvedBase} and reviewed provenance ${resolvedUpstream}.`,
      );
    }
    seenFiles.add(file);
    files.push({
      file,
      hunks: assertSafeBudget(entry['hunks'], `${label}['hunks']`),
      changedLines: assertSafeBudget(
        entry['changedLines'],
        `${label}.changedLines`,
      ),
    });
  }

  const totals = {
    totalFiles: files.length,
    totalHunks: files.reduce((sum, entry) => sum + entry.hunks, 0),
    totalChangedLines: files.reduce(
      (sum, entry) => sum + entry.changedLines,
      0,
    ),
  };
  for (const [key, total] of Object.entries(totals)) {
    assertSafeBudget(allowlist[key], `${source} ${key}`);
    if (allowlist[key] !== total) {
      throw new Error(
        `${source} ${key} mismatch: recorded ${String(
          allowlist[key],
        )}, recomputed ${String(total)}.`,
      );
    }
  }

  return {
    schemaVersion,
    baseRef: resolvedBase,
    ...(legacyProvenance ? {} : { upstreamRef: resolvedUpstream }),
    pathspec,
    migrationGoal: allowlist['migrationGoal'],
    ...totals,
    files,
  };
}

/** @param {string} allowlistPath */
const readDivergenceAllowlist = (
  allowlistPath,
  { rootDir = process.cwd() } = {},
) => {
  if (!fs.existsSync(allowlistPath)) {
    throw new Error(`Divergence allowlist does not exist: ${allowlistPath}`);
  }
  return validateDivergenceAllowlist(fs.readFileSync(allowlistPath, 'utf8'), {
    rootDir,
    source: allowlistPath,
  });
};

/** @param {{rootDir:string,ref:string,allowMissing?:boolean,allowLegacyProvenance?:boolean}} options */
const readDivergenceAllowlistAtRef = ({
  rootDir,
  ref,
  allowMissing = false,
  allowLegacyProvenance = false,
}) => {
  const repositoryRoot = resolveRepositoryTopLevel({ rootDir });
  const commit = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref,
    label: 'Allowlist ref',
  });
  const objectName = `${commit}:${DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH}`;
  const treeMatch = runGit({
    rootDir: repositoryRoot,
    args: [
      'ls-tree',
      '-z',
      '--name-only',
      commit,
      '--',
      DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH,
    ],
  })
    .split('\0')
    .filter(Boolean);
  if (!treeMatch.includes(DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH)) {
    if (allowMissing) {
      return null;
    }
    throw new Error(
      `${DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH} is missing at commit ${commit}.`,
    );
  }
  const contents = runGit({
    rootDir: repositoryRoot,
    args: ['show', objectName],
  });
  return validateDivergenceAllowlist(contents, {
    rootDir: repositoryRoot,
    source: `${DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH} at ${commit}`,
    allowLegacyProvenance,
    identityRef: commit,
  });
};

/** @param {{rootDir:string,baseRef:string,allowlistBaseRef:string,allowlistPath:string,hint?:string}} options */
const assertAllowlistBaseMatches = ({
  rootDir,
  baseRef,
  allowlistBaseRef,
  allowlistPath,
  hint,
}) => {
  const resolvedBase = resolveRequiredCommitSha({
    rootDir,
    ref: baseRef,
    label: 'Divergence run base',
  });
  const resolvedAllowlistBase = resolveRequiredCommitSha({
    rootDir,
    ref: allowlistBaseRef,
    label: `${allowlistPath} baseRef`,
  });
  if (resolvedBase === resolvedAllowlistBase) {
    return resolvedBase;
  }
  throw new Error(
    [
      `Divergence base mismatch: run base ${baseRef} (${resolvedBase}) is not the base recorded in ${allowlistPath}: ${allowlistBaseRef} (${resolvedAllowlistBase}).`,
      'Divergence budgets are cumulative counts measured at the recorded upstream base and are meaningless against any other base.',
      hint,
    ]
      .filter(Boolean)
      .join(' '),
  );
};

/** @param {{recordedPathspec:readonly string[],requestedPathspec?:readonly string[]|undefined}} options */
const assertPathspecMatches = ({ recordedPathspec, requestedPathspec }) => {
  if (requestedPathspec === undefined) {
    return;
  }
  const validated = validatePathspec(requestedPathspec, {
    label: 'Requested divergence pathspec',
  });
  if (!arraysEqual(recordedPathspec, validated)) {
    throw new Error(
      `Divergence scope mismatch: verification must use the recorded pathspec ${JSON.stringify(
        recordedPathspec,
      )}; received ${JSON.stringify(validated)}.`,
    );
  }
};

/** @param {{baseRef:string,headRef?:string|null,pathspec:readonly string[]}} options */
const buildDiffArgs = ({ baseRef, headRef, pathspec }) => [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.algorithm=histogram',
  '-c',
  'diff.indentHeuristic=true',
  'diff',
  '--no-ext-diff',
  '--no-color',
  '--no-renames',
  '--diff-filter=MD',
  '-U0',
  baseRef,
  ...(headRef != null && headRef !== '' ? [headRef] : []),
  '--',
  ...pathspec,
];

/** @param {{upstreamRef:string,headRef?:string|null,pathspec:readonly string[]}} options */
const buildProvenanceDiffArgs = ({ upstreamRef, headRef, pathspec }) => [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.algorithm=histogram',
  '-c',
  'diff.indentHeuristic=true',
  'diff',
  '--no-ext-diff',
  '--no-color',
  '-M',
  '--diff-filter=ACDMRT',
  '-U0',
  upstreamRef,
  ...(headRef != null && headRef !== '' ? [headRef] : []),
  '--',
  ...pathspec,
];

/** @param {string} value */
const stripDiffPathPrefix = value => {
  const trimmed = value.trim();
  if (trimmed === '/dev/null') {
    return null;
  }
  return trimmed.startsWith('a/') || trimmed.startsWith('b/')
    ? trimmed.slice(2)
    : trimmed;
};

/** @param {string} line */
const parseHeaderPaths = line => {
  const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
  return match !== null ? { oldPath: match[1], newPath: match[2] } : null;
};

/** @param {string} patchText */
const parsePatchRecords = patchText => {
  /** @type {(Patch & {changedLines:number,renamed:boolean})[]} */
  const records = [];
  /** @type {(Patch & {headerOldPath:string|null,headerNewPath:string|null})|null} */
  let current = null;
  let inHunk = false;

  const flush = () => {
    if (current !== null) {
      const oldPath = current.added
        ? null
        : (current.oldPath ?? current.headerOldPath);
      const newPath = current.deleted
        ? null
        : (current.newPath ?? current.headerNewPath);
      records.push({
        oldPath,
        newPath,
        hunks: current.hunks,
        addedLines: current.addedLines,
        removedLines: current.removedLines,
        changedLines: current.addedLines + current.removedLines,
        binary: current.binary,
        added: current.added,
        deleted: current.deleted,
        renamed: Boolean(oldPath && newPath && oldPath !== newPath),
      });
    }
    current = null;
  };

  for (const rawLine of patchText.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      flush();
      const header = parseHeaderPaths(line);
      current = {
        headerOldPath: header?.oldPath ?? null,
        headerNewPath: header?.newPath ?? null,
        oldPath: null,
        newPath: null,
        hunks: 0,
        addedLines: 0,
        removedLines: 0,
        binary: false,
        added: false,
        deleted: false,
      };
      inHunk = false;
      continue;
    }
    if (current === null) {
      continue;
    }
    if (line.startsWith('@@')) {
      current.hunks += 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('new file mode ')) {
        current.added = true;
      } else if (line.startsWith('deleted file mode ')) {
        current.deleted = true;
      } else if (line.startsWith('--- ')) {
        current.oldPath = stripDiffPathPrefix(line.slice(4));
        current.added ||= current.oldPath === null;
      } else if (line.startsWith('+++ ')) {
        current.newPath = stripDiffPathPrefix(line.slice(4));
        current.deleted ||= current.newPath === null;
      } else if (line.startsWith('rename from ')) {
        current.oldPath = line.slice('rename from '.length);
      } else if (line.startsWith('rename to ')) {
        current.newPath = line.slice('rename to '.length);
      } else if (line.startsWith('Binary files ')) {
        current.binary = true;
      }
      continue;
    }
    if (line.startsWith('+')) {
      current.addedLines += 1;
    } else if (line.startsWith('-')) {
      current.removedLines += 1;
    }
  }
  flush();
  return records;
};

/** @param {string} patchText @param {{filePattern?:RegExp|null,forkOwnedPackageRoots?:readonly string[]}} [options] */
const parseDivergenceDiff = (
  patchText,
  { filePattern = DIVERGENCE_FILE_PATTERN, forkOwnedPackageRoots = [] } = {},
) =>
  parsePatchRecords(patchText)
    .filter(record => {
      if (!record.added) {
        return true;
      }
      const file = record.newPath;
      return (
        file !== null &&
        !forkOwnedPackageRoots.some(root => pathIsInScope(file, root))
      );
    })
    .map(record => ({
      file: record.renamed
        ? record.oldPath
        : (record.newPath ?? record.oldPath),
      hunks: record.binary ? Math.max(record.hunks, 1) : record.hunks,
      changedLines: record.binary
        ? Math.max(record.changedLines, 1)
        : record.changedLines,
      addedLines: record.binary
        ? Math.max(record.addedLines, 1)
        : record.addedLines,
      removedLines: record.removedLines,
    }))
    .filter(
      /** @returns {entry is Measurement} */
      entry =>
        entry.file !== null &&
        entry.file !== '' &&
        (filePattern === null || filePattern.test(entry.file)),
    )
    .sort((left, right) => lexicalCompare(left.file, right.file));

/** @param {RunOptions & {filePattern?:RegExp|null}} options */
const measureDivergence = ({
  rootDir = process.cwd(),
  baseRef = DEFAULT_DIVERGENCE_BASE_REF,
  upstreamRef = baseRef,
  headRef,
  pathspec = DEFAULT_PATHSPEC,
  filePattern = DIVERGENCE_FILE_PATTERN,
} = {}) => {
  const repositoryRoot = resolveRepositoryTopLevel({ rootDir });
  const validatedPathspec = validatePathspec(pathspec);
  const resolvedBase = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: baseRef,
    label: 'Divergence base',
  });
  const resolvedUpstream = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: upstreamRef,
    label: 'Reviewed upstream provenance',
  });
  assertAncestor({
    rootDir: repositoryRoot,
    ancestorRef: resolvedBase,
    descendantRef: resolvedUpstream,
    label: 'Reviewed upstream provenance ancestry mismatch',
  });
  const resolvedHead = Boolean(headRef)
    ? resolveRequiredCommitSha({
        rootDir: repositoryRoot,
        ref: headRef,
        label: 'Divergence head',
      })
    : null;
  const comparisonHead =
    resolvedHead ??
    resolveRequiredCommitSha({
      rootDir: repositoryRoot,
      ref: 'HEAD',
      label: 'Divergence worktree HEAD',
    });
  assertAncestor({
    rootDir: repositoryRoot,
    ancestorRef: resolvedUpstream,
    descendantRef: comparisonHead,
    label: 'Reviewed upstream provenance is not incorporated in the target',
  });
  const patchText = runGit({
    rootDir: repositoryRoot,
    args: buildProvenanceDiffArgs({
      upstreamRef: resolvedUpstream,
      headRef: resolvedHead,
      pathspec: validatedPathspec,
    }),
  });
  const { upstreamSet, ownership } = buildProvenanceOwnership({
    rootDir: repositoryRoot,
    auditedBaseRef: resolvedBase,
    upstreamRef: resolvedUpstream,
    pathspec: validatedPathspec,
  });
  const upstreamTreeSet = upstreamSet;
  const forkOwnedPackageRoots = resolveForkOwnedPackageRoots(upstreamTreeSet);
  /** @type {Map<string,Measurement>} */
  const grouped = new Map();
  for (const record of parsePatchRecords(patchText)) {
    let identity =
      (record.oldPath && ownership.get(record.oldPath)) ||
      (record.newPath && ownership.get(record.newPath)) ||
      null;
    if (identity === null || identity === '') {
      const file = record.newPath;
      if (
        (!record.added && !record.renamed) ||
        file === null ||
        forkOwnedPackageRoots.some(root => pathIsInScope(file, root))
      ) {
        continue;
      }
      identity = file;
    }
    if (filePattern != null && !filePattern.test(identity)) {
      continue;
    }
    const current = grouped.get(identity) ?? {
      file: identity,
      hunks: 0,
      changedLines: 0,
      addedLines: 0,
      removedLines: 0,
    };
    current.hunks += record.binary ? Math.max(record.hunks, 1) : record.hunks;
    current.changedLines += record.binary
      ? Math.max(record.changedLines, 1)
      : record.changedLines;
    current.addedLines += record.binary
      ? Math.max(record.addedLines, 1)
      : record.addedLines;
    current.removedLines += record.removedLines;
    grouped.set(identity, current);
  }
  const files = [...grouped.values()]
    .filter(entry => entry.hunks > 0 || entry.changedLines > 0)
    .sort((left, right) => lexicalCompare(left.file, right.file));
  return {
    baseRef: resolvedBase,
    upstreamRef: resolvedUpstream,
    headRef: resolvedHead,
    files,
    totalFiles: files.length,
    totalHunks: files.reduce((sum, entry) => sum + entry.hunks, 0),
    totalChangedLines: files.reduce(
      (sum, entry) => sum + entry.changedLines,
      0,
    ),
  };
};

/** @param {{baseRef:string,upstreamRef?:string,pathspec:readonly string[],files?:readonly Budget[]}} options */
const createDivergenceSnapshot = ({
  baseRef,
  upstreamRef = baseRef,
  pathspec,
  files = [],
}) => {
  const budgets = [...files]
    .map(entry => ({
      file: entry.file,
      hunks: entry.hunks,
      changedLines: entry.changedLines,
    }))
    .sort((left, right) => lexicalCompare(left.file, right.file));
  return {
    schemaVersion: DIVERGENCE_SCHEMA_VERSION,
    baseRef,
    upstreamRef,
    pathspec: [...pathspec],
    migrationGoal:
      'Shrink-only budget of fork edits inside upstream-owned files. Every entry is debt: move it upstream or behind an extension point, then re-run --write-divergence-allowlist.',
    totalFiles: budgets.length,
    totalHunks: budgets.reduce((sum, entry) => sum + entry.hunks, 0),
    totalChangedLines: budgets.reduce(
      (sum, entry) => sum + entry.changedLines,
      0,
    ),
    files: budgets,
  };
};

const PATHSPEC_TOKEN = '__ULTRAMODERN_PATHSPEC__';
/** @param {Snapshot} snapshot */
const serializeDivergenceSnapshot = snapshot => {
  const inlinePathspec = JSON.stringify(snapshot.pathspec);
  const body = JSON.stringify(
    { ...snapshot, pathspec: PATHSPEC_TOKEN },
    null,
    2,
  );
  return `  "pathspec": ${inlinePathspec},`.length > 80
    ? `${JSON.stringify(snapshot, null, 2)}\n`
    : `${body.replace(`"${PATHSPEC_TOKEN}"`, inlinePathspec)}\n`;
};

/** @param {{measuredFiles?:readonly Budget[],allowlistFiles?:readonly Budget[],completeScope?:boolean}} options */
const compareDivergence = ({
  measuredFiles = [],
  allowlistFiles = [],
  completeScope = false,
} = {}) => {
  const allowedByFile = new Map(
    allowlistFiles.map(entry => [entry.file, entry]),
  );
  const measuredByFile = new Map(
    measuredFiles.map(entry => [entry.file, entry]),
  );
  const violations = [];
  const shrunk = [];

  for (const measured of measuredFiles) {
    const allowed = allowedByFile.get(measured.file);
    if (allowed === undefined) {
      violations.push({
        reason: 'unallowlisted-divergence',
        file: measured.file,
        budgetHunks: 0,
        budgetChangedLines: 0,
        measuredHunks: measured.hunks,
        measuredChangedLines: measured.changedLines,
      });
      continue;
    }
    const lineGrowth = measured.changedLines > allowed.changedLines;
    const hunkGrowth = measured.hunks > allowed.hunks;
    if (lineGrowth || hunkGrowth) {
      violations.push({
        reason: lineGrowth ? 'line-budget-exceeded' : 'hunk-budget-exceeded',
        file: measured.file,
        budgetHunks: allowed.hunks,
        budgetChangedLines: allowed.changedLines,
        measuredHunks: measured.hunks,
        measuredChangedLines: measured.changedLines,
      });
      continue;
    }
    if (
      measured.changedLines < allowed.changedLines ||
      measured.hunks < allowed.hunks
    ) {
      shrunk.push({
        file: measured.file,
        budgetHunks: allowed.hunks,
        budgetChangedLines: allowed.changedLines,
        measuredHunks: measured.hunks,
        measuredChangedLines: measured.changedLines,
      });
    }
  }

  const cleared = completeScope
    ? allowlistFiles
        .filter(entry => !measuredByFile.has(entry.file))
        .map(entry => ({
          file: entry.file,
          budgetHunks: entry.hunks,
          budgetChangedLines: entry.changedLines,
          measuredHunks: 0,
          measuredChangedLines: 0,
        }))
    : [];

  return {
    violations: violations.sort(
      (left, right) =>
        right.measuredChangedLines - right.budgetChangedLines ||
        lexicalCompare(left.file, right.file),
    ),
    shrunk,
    cleared,
    ok: violations.length === 0,
  };
};

/** @param {Transition} options */
const checkAllowlistGovernance = ({ baseAllowlist, headAllowlist }) => {
  const introduced = baseAllowlist === null;
  const provenanceModelMigrated =
    !introduced &&
    baseAllowlist.schemaVersion === 1 &&
    headAllowlist.schemaVersion === DIVERGENCE_SCHEMA_VERSION &&
    baseAllowlist.baseRef === DEFAULT_UPSTREAM_PROVENANCE_REF &&
    headAllowlist.baseRef === DEFAULT_DIVERGENCE_BASE_REF &&
    headAllowlist.upstreamRef === DEFAULT_UPSTREAM_PROVENANCE_REF &&
    arraysEqual(baseAllowlist.pathspec, headAllowlist.pathspec) &&
    baseAllowlist.totalFiles === headAllowlist.totalFiles &&
    baseAllowlist.totalHunks === headAllowlist.totalHunks &&
    baseAllowlist.totalChangedLines === headAllowlist.totalChangedLines &&
    JSON.stringify(baseAllowlist.files) === JSON.stringify(headAllowlist.files);
  const reAnchored =
    !introduced &&
    !provenanceModelMigrated &&
    baseAllowlist.baseRef !== headAllowlist.baseRef;
  const provenanceChanged =
    !introduced &&
    !provenanceModelMigrated &&
    baseAllowlist.upstreamRef !== headAllowlist.upstreamRef;
  const scopeChanged =
    !introduced && !arraysEqual(baseAllowlist.pathspec, headAllowlist.pathspec);
  const comparison = introduced
    ? { violations: [] }
    : compareDivergence({
        allowlistFiles: baseAllowlist.files,
        measuredFiles: headAllowlist.files,
      });
  return {
    growth: comparison.violations,
    introduced,
    provenanceModelMigrated,
    reAnchored,
    provenanceChanged,
    scopeChanged,
    transition:
      introduced ||
      provenanceModelMigrated ||
      reAnchored ||
      provenanceChanged ||
      scopeChanged,
    ok:
      comparison.violations.length === 0 &&
      !introduced &&
      !provenanceModelMigrated &&
      !reAnchored &&
      !provenanceChanged &&
      !scopeChanged,
  };
};

/** @param {string} output */
const parseNameStatus = output => {
  const tokens = output.split('\0').filter(Boolean);
  const records = [];
  for (let index = 0; index < tokens.length; ) {
    const status = tokens[index++];
    const oldPath = tokens[index++];
    if (status === undefined || oldPath === undefined) {
      throw new Error('Unexpected truncated git --name-status -z output.');
    }
    if (status.startsWith('R') || status.startsWith('C')) {
      const newPath = tokens[index++];
      if (newPath === undefined) {
        throw new Error('Unexpected truncated git rename record.');
      }
      records.push({ status, oldPath, newPath });
    } else {
      records.push({ status, oldPath, newPath: oldPath });
    }
  }
  return records;
};

/** @param {Provenance} options */
function buildProvenanceOwnership({
  rootDir,
  auditedBaseRef,
  upstreamRef,
  pathspec,
}) {
  const auditedPaths = listTreePaths({
    rootDir,
    baseRef: auditedBaseRef,
    pathspec,
  });
  const auditedSet = new Set(auditedPaths);
  /** @type {Map<string,string>} */
  const ownership = new Map();
  const upstreamPaths = listTreePaths({
    rootDir,
    baseRef: upstreamRef,
    pathspec,
  });
  if (auditedBaseRef !== upstreamRef) {
    const status = runGit({
      rootDir,
      args: [
        '-c',
        'core.quotePath=false',
        'diff',
        '--name-status',
        '-z',
        '-M',
        auditedBaseRef,
        upstreamRef,
        '--',
        ...pathspec,
      ],
    });
    for (const record of parseNameStatus(status)) {
      if (record.status.startsWith('R') && auditedSet.has(record.oldPath)) {
        ownership.set(record.newPath, record.oldPath);
      }
    }
  }
  for (const file of upstreamPaths) {
    if (!ownership.has(file)) {
      ownership.set(file, file);
    }
  }

  return {
    auditedSet,
    upstreamSet: new Set(upstreamPaths),
    ownership,
  };
}

/** @param {Provenance & {comparisonRef:string}} options */
const buildOwnershipMap = ({
  rootDir,
  auditedBaseRef,
  upstreamRef,
  comparisonRef,
  pathspec,
}) => {
  const { upstreamSet, ownership } = buildProvenanceOwnership({
    rootDir,
    auditedBaseRef,
    upstreamRef,
    pathspec,
  });

  assertAncestor({
    rootDir,
    ancestorRef: upstreamRef,
    descendantRef: comparisonRef,
    label:
      'Reviewed upstream provenance is not incorporated in the governance base',
  });
  if (upstreamRef !== comparisonRef) {
    const status = runGit({
      rootDir,
      args: [
        '-c',
        'core.quotePath=false',
        'diff',
        '--name-status',
        '-z',
        '-M',
        upstreamRef,
        comparisonRef,
        '--',
        ...pathspec,
      ],
    });
    for (const record of parseNameStatus(status)) {
      if (record.status.startsWith('R')) {
        const owner = ownership.get(record.oldPath);
        if (owner !== undefined && owner !== '') {
          ownership.set(record.newPath, owner);
        }
      }
    }
  }
  const forkOwnedPackageRoots = resolveForkOwnedPackageRoots(upstreamSet);
  for (const file of listTreePaths({
    rootDir,
    baseRef: comparisonRef,
    pathspec,
  })) {
    if (
      !ownership.has(file) &&
      !forkOwnedPackageRoots.some(root => pathIsInScope(file, root))
    ) {
      ownership.set(file, file);
    }
  }
  return {
    upstreamOwnedSet: new Set(ownership.keys()),
    forkOwnedPackageRoots,
    ownership,
  };
};

/** @param {readonly Budget[]} files */
const metricByFile = files => new Map(files.map(entry => [entry.file, entry]));
/** @param {readonly Budget[]} files @param {Map<string,string>} ownership */
const metricByOwner = (files, ownership) => {
  /** @type {Map<string,Metric>} */
  const metrics = new Map();
  for (const entry of files) {
    const owner = ownership.get(entry.file) ?? entry.file;
    const current = metrics.get(owner) ?? { hunks: 0, changedLines: 0 };
    current.hunks += entry.hunks;
    current.changedLines += entry.changedLines;
    metrics.set(owner, current);
  }
  return metrics;
};
const EMPTY_METRIC = Object.freeze({ hunks: 0, changedLines: 0 });
/** @param {Metric} before @param {Metric} after */
const isGenuineShrink = (before, after) =>
  after.hunks <= before.hunks &&
  after.changedLines <= before.changedLines &&
  (after.hunks < before.hunks || after.changedLines < before.changedLines);

/** @param {Provenance & RangeRefs} options */
const measureRule5Changes = ({
  rootDir,
  auditedBaseRef,
  upstreamRef,
  mergeBaseRef,
  headRef,
  pathspec,
}) => {
  const { upstreamOwnedSet, forkOwnedPackageRoots, ownership } =
    buildOwnershipMap({
      rootDir,
      auditedBaseRef,
      upstreamRef,
      comparisonRef: mergeBaseRef,
      pathspec,
    });
  const patchText = runGit({
    rootDir,
    args: [
      '-c',
      'core.quotePath=false',
      '-c',
      'diff.algorithm=histogram',
      '-c',
      'diff.indentHeuristic=true',
      'diff',
      '--no-ext-diff',
      '--no-color',
      '-M',
      '--diff-filter=ACDMRT',
      '-U0',
      mergeBaseRef,
      headRef,
      '--',
      ...pathspec,
    ],
  });
  /** @type {Map<string,{file:string,currentPaths:Set<string>,addedLines:number,removedLines:number,renamed:boolean,binary:boolean}>} */
  const grouped = new Map();
  for (const record of parsePatchRecords(patchText)) {
    const { oldPath, newPath } = record;
    let owner =
      (oldPath && ownership.get(oldPath)) ||
      (newPath && ownership.get(newPath)) ||
      (oldPath !== null && oldPath !== '' && upstreamOwnedSet.has(oldPath)
        ? oldPath
        : null) ||
      (newPath !== null && newPath !== '' && upstreamOwnedSet.has(newPath)
        ? newPath
        : null);
    if (
      (owner === null || owner === '') &&
      (record.added || record.renamed) &&
      newPath !== null &&
      newPath !== '' &&
      !forkOwnedPackageRoots.some(root => pathIsInScope(newPath, root))
    ) {
      owner = newPath;
      ownership.set(newPath, owner);
    }
    if (owner === null || owner === '') {
      continue;
    }
    if (record.renamed && newPath !== null && newPath !== '') {
      ownership.set(newPath, owner);
    }
    const current = grouped.get(owner) ?? {
      file: owner,
      currentPaths: new Set(),
      addedLines: 0,
      removedLines: 0,
      renamed: false,
      binary: false,
    };
    if (newPath !== null && newPath !== '') {
      current.currentPaths.add(newPath);
    }
    current.addedLines += record.addedLines;
    current.removedLines += record.removedLines;
    current.renamed ||= record.renamed;
    current.binary ||= record.binary;
    grouped.set(owner, current);
  }

  const before = metricByOwner(
    measureDivergence({
      rootDir,
      baseRef: auditedBaseRef,
      upstreamRef,
      headRef: mergeBaseRef,
      pathspec,
    }).files,
    ownership,
  );
  const after = metricByOwner(
    measureDivergence({
      rootDir,
      baseRef: auditedBaseRef,
      upstreamRef,
      headRef,
      pathspec,
    }).files,
    ownership,
  );

  return [...grouped.values()]
    .map(change => {
      const beforeMetric = before.get(change.file) ?? EMPTY_METRIC;
      const afterMetric = after.get(change.file) ?? EMPTY_METRIC;
      return {
        file: change.file,
        ownedPaths: [...ownership.entries()]
          .filter(([, owner]) => owner === change.file)
          .map(([file]) => file)
          .sort(lexicalCompare),
        currentPaths: [...change.currentPaths].sort(lexicalCompare),
        addedLines: change.addedLines,
        removedLines: change.removedLines,
        changedLines: change.addedLines + change.removedLines,
        renamed: change.renamed,
        binary: change.binary,
        beforeHunks: beforeMetric.hunks,
        beforeChangedLines: beforeMetric.changedLines,
        afterHunks: afterMetric.hunks,
        afterChangedLines: afterMetric.changedLines,
        genuineShrink: isGenuineShrink(beforeMetric, afterMetric),
      };
    })
    .sort((left, right) => lexicalCompare(left.file, right.file));
};

/** @param {RangeRefs} options */
const checkLedgerChanged = ({ rootDir, mergeBaseRef, headRef }) =>
  runGit({
    rootDir,
    args: [
      'diff',
      '--name-only',
      mergeBaseRef,
      headRef,
      '--',
      DIVERGENCE_LEDGER_REPO_PATH,
    ],
  }).trim().length > 0;

/** @param {string} line */
const splitMarkdownTableRow = line => {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) {
    return null;
  }
  const cells = [];
  let cell = '';
  let inCode = false;
  let escaped = false;
  for (const character of trimmed.slice(1, -1)) {
    if (escaped) {
      cell += character;
      escaped = false;
    } else if (character === '\\') {
      escaped = true;
    } else if (character === '`') {
      inCode = !inCode;
      cell += character;
    } else if (character === '|' && !inCode) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += character;
    }
  }
  if (escaped || inCode) {
    return null;
  }
  cells.push(cell.trim());
  return cells;
};

/** @param {string} cell */
const normalizeLedgerHeader = cell =>
  cell.replace(/[*_`]/g, '').trim().toLowerCase();

/** @param {string[]} cells */
const isMarkdownSeparatorRow = cells =>
  cells.every(cell => /^:?-{3,}:?$/.test(cell.replace(/\s/g, '')));

/** @param {string} cell */
const stripMarkdownCell = cell =>
  cell
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/<[^>]*>/gu, '')
    .replace(/[`*_]/g, '')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();

/** @param {string} value */
const isMissingLedgerValue = value =>
  value.length === 0 || /^(?:-|—|none|n\/a)$/iu.test(value);

/** @param {string} cell */
const parseLedgerDisposition = cell => {
  const tokens = [...cell.matchAll(/`([^`]+)`/g)].map(match =>
    match[0].slice(1, -1),
  );
  const invalidTokens = tokens.filter(
    token => !ALLOWED_LEDGER_DISPOSITIONS.has(token),
  );
  const normalizedTokens = [...new Set(tokens)].sort(lexicalCompare);
  const annotationFree = cell
    .replace(/`[^`]+`/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/(?:\s+—\s+|\s+-\s+).*$/u, '')
    .trim();
  return {
    value: normalizedTokens.join(' + '),
    valid:
      tokens.length > 0 &&
      invalidTokens.length === 0 &&
      /^[+/,;\s]*$/u.test(annotationFree),
  };
};

/** @param {Evidence} row */
const ledgerEvidenceKey = row =>
  JSON.stringify({
    path: row.path,
    owner: row.owner,
    reason: row.reason,
    disposition: row.disposition,
    problems: row.problems,
  });

/** @param {string} contents */
const parseHistoricalLedgerEvidenceRows = contents => {
  const lines = contents.split(/\r?\n/);
  const rows = [];
  let columns = null;
  let awaitingSeparator = false;
  const acceptedPathHeaders = new Set([
    'audited-base-owned path',
    'audited-base-owned path(s)',
    'upstream-owned path',
  ]);

  for (const line of lines) {
    const cells = splitMarkdownTableRow(line);
    if (cells === null) {
      columns = null;
      awaitingSeparator = false;
      continue;
    }
    const headers = cells.map(normalizeLedgerHeader);
    const candidateColumns = {
      path: headers.findIndex(header => acceptedPathHeaders.has(header)),
      owner: headers.findIndex(header => header === 'owner'),
      reason: headers.findIndex(header => header.includes('reason')),
      disposition: headers.findIndex(header => header === 'disposition'),
    };
    if (Object.values(candidateColumns).every(index => index >= 0)) {
      columns = candidateColumns;
      awaitingSeparator = true;
      continue;
    }
    if (awaitingSeparator) {
      if (!isMarkdownSeparatorRow(cells)) {
        columns = null;
      }
      awaitingSeparator = false;
      continue;
    }
    if (columns === null || isMarkdownSeparatorRow(cells)) {
      continue;
    }
    const maxColumn = Math.max(...Object.values(columns));
    if (cells.length <= maxColumn) {
      continue;
    }
    const pathCell = cells[columns.path];
    const ownerCell = cells[columns.owner];
    const reasonCell = cells[columns.reason];
    const dispositionCell = cells[columns.disposition];
    if (
      pathCell === undefined ||
      ownerCell === undefined ||
      reasonCell === undefined ||
      dispositionCell === undefined
    )
      continue;
    const pathMatch = /^`([^`]+)`$/u.exec(pathCell);
    const codePaths = [...pathCell.matchAll(/`([^`]+)`/g)].map(
      match => match[1],
    );
    const pathValue = pathMatch?.[1] ?? codePaths[0];
    if (pathValue === undefined) continue;
    const owner = stripMarkdownCell(ownerCell);
    const reason = stripMarkdownCell(reasonCell);
    const disposition = parseLedgerDisposition(dispositionCell);
    const problems = [];
    if (pathMatch === null) {
      problems.push('path must be exactly one backticked canonical path');
    } else {
      try {
        validateCanonicalRepoPath(pathValue, 'ledger path');
        if (/[{}]/u.test(pathValue)) {
          problems.push('path must not use grouping syntax');
        } else if (!DIVERGENCE_FILE_PATTERN.test(pathValue)) {
          problems.push('path is outside packages/**');
        }
      } catch {
        problems.push('path is not canonical');
      }
    }
    if (isMissingLedgerValue(owner)) {
      problems.push('owner is missing');
    }
    if (isMissingLedgerValue(reason)) {
      problems.push('reason is missing');
    }
    if (!disposition.valid) {
      problems.push('disposition is missing or invalid');
    }
    const row = {
      raw: line.trimEnd(),
      path: pathValue,
      owner,
      reason,
      disposition: disposition.value,
      problems,
    };
    rows.push({ ...row, key: ledgerEvidenceKey(row) });
  }
  return rows;
};

// The legacy grammar is read-only historical evidence. Current ledgers have
// one versioned data block; Markdown layout cannot grant governance rights.
const LEDGER_DATA_START = '<!-- fork-evidence:v1 -->';
const LEDGER_DATA_END = '<!-- /fork-evidence:v1 -->';
const LEDGER_VIEW_START = '<!-- fork-evidence:table -->';
const LEDGER_VIEW_END = '<!-- /fork-evidence:table -->';
// Representation changes must preserve the historical semantic key. Formatting
// and invisible comments cannot authorize a new upstream-owned change.
/** @param {unknown} value */
const normalizeEvidenceText = value =>
  typeof value === 'string' ? stripMarkdownCell(value) : '';

/** @param {string} contents */
const parseLedgerEvidenceRows = (contents, { historical = false } = {}) => {
  const starts = contents.split(LEDGER_DATA_START);
  if (
    starts.length === 1 &&
    historical &&
    !contents.includes('fork-evidence:')
  ) {
    return parseHistoricalLedgerEvidenceRows(contents);
  }
  if (
    starts.length !== 2 ||
    contents.split(LEDGER_DATA_END).length !== 2 ||
    contents.indexOf(LEDGER_DATA_END) < contents.indexOf(LEDGER_DATA_START)
  ) {
    throw new Error(
      'FORK-DIVERGENCE.md requires exactly one fork-evidence:v1 block.',
    );
  }
  const match = /^\s*```json\s*\n([\s\S]*?)\n```\s*$/.exec(
    contents.slice(
      contents.indexOf(LEDGER_DATA_START) + LEDGER_DATA_START.length,
      contents.indexOf(LEDGER_DATA_END),
    ),
  );
  if (match?.[1] === undefined)
    throw new Error('Malformed fork-evidence:v1 JSON block.');
  /** @type {unknown} */
  const data = JSON.parse(match[1]);
  if (
    !isPlainObject(data) ||
    Object.keys(data).sort().join(',') !== 'entries,schemaVersion' ||
    data['schemaVersion'] !== 1 ||
    !Array.isArray(data['entries'])
  ) {
    throw new Error(
      'Invalid fork evidence schema; expected version 1 and entries.',
    );
  }
  return data['entries'].map((entry, index) => {
    if (
      !isPlainObject(entry) ||
      Object.keys(entry).sort().join(',') !== 'dispositions,owner,path,reason'
    ) {
      throw new Error(
        `Invalid fork evidence entry ${index}: unknown or missing fields.`,
      );
    }
    const ledgerPath = validateCanonicalRepoPath(entry['path'], 'ledger path');
    if (!DIVERGENCE_FILE_PATTERN.test(ledgerPath) || /[{}]/u.test(ledgerPath)) {
      throw new Error(`Invalid fork evidence path ${entry['path']}.`);
    }
    const owner = normalizeEvidenceText(entry['owner']);
    const reason = normalizeEvidenceText(entry['reason']);
    if (isMissingLedgerValue(owner) || isMissingLedgerValue(reason)) {
      throw new Error(
        `Fork evidence ${entry['path']} requires owner and reason.`,
      );
    }
    if (
      !Array.isArray(entry['dispositions']) ||
      entry['dispositions'].length === 0 ||
      entry['dispositions'].some(
        value => !ALLOWED_LEDGER_DISPOSITIONS.has(value),
      ) ||
      new Set(entry['dispositions']).size !== entry['dispositions'].length
    ) {
      throw new Error(
        `Fork evidence ${entry['path']} has invalid dispositions.`,
      );
    }
    const row = {
      path: ledgerPath,
      owner,
      reason,
      disposition: [...entry['dispositions']].sort(lexicalCompare).join(' + '),
      problems: [],
    };
    return { ...row, raw: JSON.stringify(entry), key: ledgerEvidenceKey(row) };
  });
};

/** @param {string} contents */
const renderLedgerEvidence = contents => {
  const rows = parseLedgerEvidenceRows(contents);
  /** @param {string} value */
  const escapeCell = value =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\|/g, '&#124;')
      .replace(/`/g, '&#96;');
  const table = [
    LEDGER_VIEW_START,
    '| Upstream-owned path | Owner | Reason | Disposition |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      row =>
        `| \`${escapeCell(row.path)}\` | ${escapeCell(row.owner)} | ${escapeCell(row.reason)} | ${row.disposition
          .split(' + ')
          .map(value => `\`${value}\``)
          .join(' + ')} |`,
    ),
    LEDGER_VIEW_END,
  ].join('\n');
  if (
    contents.split(LEDGER_VIEW_START).length !== 2 ||
    contents.split(LEDGER_VIEW_END).length !== 2
  ) {
    throw new Error(
      'FORK-DIVERGENCE.md requires exactly one generated evidence table.',
    );
  }
  const start = contents.indexOf(LEDGER_VIEW_START);
  const end = contents.indexOf(LEDGER_VIEW_END, start) + LEDGER_VIEW_END.length;
  if (end < start)
    throw new Error('Invalid generated evidence table ordering.');
  return contents.slice(0, start) + table + contents.slice(end);
};

/** @param {{rootDir:string,headRef?:string|undefined}} options */
const validateLedgerDocument = ({ rootDir, headRef }) => {
  const contents = Boolean(headRef)
    ? runGit({
        rootDir,
        args: [
          'show',
          `${resolveRequiredCommitSha({ rootDir, ref: headRef, label: 'Ledger head' })}:${DIVERGENCE_LEDGER_REPO_PATH}`,
        ],
      })
    : fs.readFileSync(path.join(rootDir, DIVERGENCE_LEDGER_REPO_PATH), 'utf8');
  if (renderLedgerEvidence(contents) !== contents) {
    throw new Error(
      'FORK-DIVERGENCE.md evidence table is stale; run scripts/ultramodern-boundary-check/render-ledger.js.',
    );
  }
};

/** @param {RangeRefs} options */
const collectLedgerEvidence = ({ rootDir, mergeBaseRef, headRef }) => {
  /** @param {string} ref */
  const readLedgerAtRef = ref =>
    runGit({
      rootDir,
      args: ['show', `${ref}:${DIVERGENCE_LEDGER_REPO_PATH}`],
      allowFailure: true,
    }) ?? '';
  const baseRows = parseLedgerEvidenceRows(readLedgerAtRef(mergeBaseRef), {
    historical: true,
  });
  const headRows = parseLedgerEvidenceRows(readLedgerAtRef(headRef));
  const baseKeys = new Set(baseRows.map(row => row.key));
  const rows = headRows.filter(row => !baseKeys.has(row.key));
  /** @type {Map<string,EvidenceRow[]>} */
  const byFile = new Map();
  for (const row of rows) {
    const candidates = byFile.get(row.path) ?? [];
    candidates.push(row);
    byFile.set(row.path, candidates);
  }
  return { changed: rows.length > 0, rows, byFile };
};

/** @param {{evidence:ReturnType<typeof collectLedgerEvidence>,file:string}} options */
const validateLedgerEvidenceForFile = ({ evidence, file }) => {
  const rows = evidence.byFile.get(file) ?? [];
  if (rows.length === 0) {
    return `Non-shrink upstream-owned change ${file} requires a same-PR strict FORK-DIVERGENCE.md row with the exact path, owner, reason, and disposition.`;
  }
  const valid = rows.filter(row => row.problems.length === 0);
  if (valid.length === 1 && rows.length === 1) {
    return null;
  }
  if (valid.length > 1 || (valid.length === 1 && rows.length > 1)) {
    return `FORK-DIVERGENCE.md has ambiguous duplicate/conflicting same-PR rows for ${file}; exactly one strict row is required.`;
  }
  return `FORK-DIVERGENCE.md row for ${file} is invalid: ${rows
    .flatMap(row => row.problems)
    .filter((problem, index, all) => all.indexOf(problem) === index)
    .join(', ')}.`;
};

/** @param {RangeRefs & Pins & {baseAllowlist:Snapshot|null,headAllowlist:Snapshot|null}} options */
const evaluateDivergenceGovernance = ({
  rootDir,
  mergeBaseRef,
  headRef,
  baseAllowlist,
  headAllowlist,
  expectedBaseRef,
  expectedUpstreamRef,
}) => {
  const repositoryRoot = resolveRepositoryTopLevel({ rootDir });
  const mergeBase = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: mergeBaseRef,
    label: 'Governance merge-base',
  });
  const head = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: headRef,
    label: 'Governance head',
  });
  const validatedHead = validateDivergenceAllowlist(headAllowlist, {
    rootDir: repositoryRoot,
    source: 'head divergence allowlist',
    identityRef: head,
  });
  if (Boolean(expectedBaseRef) && validatedHead.baseRef !== expectedBaseRef) {
    throw new Error(
      `Canonical audited base mismatch: expected ${expectedBaseRef}, received ${validatedHead.baseRef}.`,
    );
  }
  if (
    Boolean(expectedUpstreamRef) &&
    validatedHead.upstreamRef !== expectedUpstreamRef
  ) {
    throw new Error(
      `Canonical upstream provenance mismatch: expected ${expectedUpstreamRef}, received ${validatedHead.upstreamRef}.`,
    );
  }
  const validatedBase =
    baseAllowlist === null
      ? null
      : validateDivergenceAllowlist(baseAllowlist, {
          rootDir: repositoryRoot,
          source: 'merge-base divergence allowlist',
          allowLegacyProvenance: true,
          identityRef: mergeBase,
        });
  const allowlist = checkAllowlistGovernance({
    baseAllowlist: validatedBase,
    headAllowlist: validatedHead,
  });
  const ledgerChanged = checkLedgerChanged({
    rootDir: repositoryRoot,
    mergeBaseRef: mergeBase,
    headRef: head,
  });
  const ledgerEvidence = collectLedgerEvidence({
    rootDir: repositoryRoot,
    mergeBaseRef: mergeBase,
    headRef: head,
  });
  const rule5Changes = measureRule5Changes({
    rootDir: repositoryRoot,
    auditedBaseRef: validatedHead.baseRef,
    upstreamRef: validatedHead.upstreamRef,
    mergeBaseRef: mergeBase,
    headRef: head,
    pathspec: validatedHead.pathspec,
  });
  const measuredHead = measureDivergence({
    rootDir: repositoryRoot,
    baseRef: validatedHead.baseRef,
    upstreamRef: validatedHead.upstreamRef,
    headRef: head,
    pathspec: validatedHead.pathspec,
  });
  const measuredByFile = metricByFile(measuredHead.files);
  const comparison = compareDivergence({
    measuredFiles: measuredHead.files,
    allowlistFiles: validatedHead.files,
    completeScope: true,
  });
  const errors = [];
  const ledgerEvidenceChecked = new Set();
  /** @param {string} file */
  const requireLedgerEvidence = file => {
    if (ledgerEvidenceChecked.has(file)) {
      return;
    }
    ledgerEvidenceChecked.add(file);
    const error = validateLedgerEvidenceForFile({
      evidence: ledgerEvidence,
      file,
    });
    if (error !== null) {
      errors.push(error);
    }
  };

  if (allowlist.reAnchored || allowlist.scopeChanged) {
    errors.push(
      'Audited-base and scope transitions cannot be authorized by unrelated per-file ledger rows; a dedicated identity-preserving transition evidence contract is required.',
    );
  }
  if (
    allowlist.introduced &&
    !rule5Changes.some(change => !change.genuineShrink)
  ) {
    errors.push(
      'Initial allowlist introduction requires an attributable non-shrink package change with its own strict ledger row; unrelated transition prose cannot authorize it.',
    );
  }
  if (allowlist.provenanceChanged) {
    errors.push(
      'Reviewed upstream provenance transitions cannot reset divergence debt; design and review an identity-preserving budget carry-forward before changing upstreamRef.',
    );
  }
  if (comparison.violations.length > 0) {
    errors.push(
      `The committed head allowlist does not cover the committed head measurement (${String(
        comparison.violations.length,
      )} violation(s)).`,
    );
  }

  const requireExactSnapshot =
    allowlist.transition && !allowlist.provenanceModelMigrated;
  if (requireExactSnapshot) {
    const expected = createDivergenceSnapshot({
      baseRef: validatedHead.baseRef,
      upstreamRef: validatedHead.upstreamRef,
      pathspec: validatedHead.pathspec,
      files: measuredHead.files,
    });
    if (
      serializeDivergenceSnapshot(expected) !==
      serializeDivergenceSnapshot(validatedHead)
    ) {
      errors.push(
        'An audited-base/provenance/scope/initial allowlist transition must record the complete committed-head snapshot exactly.',
      );
    }
  } else {
    for (const growth of allowlist.growth) {
      requireLedgerEvidence(growth.file);
      const actual = measuredByFile.get(growth.file);
      if (
        actual === undefined ||
        actual.hunks !== growth.measuredHunks ||
        actual.changedLines !== growth.measuredChangedLines
      ) {
        errors.push(
          `Raised budget for ${growth.file} does not exactly match the committed-head measurement.`,
        );
      }
    }
  }

  for (const change of rule5Changes) {
    if (change.genuineShrink) {
      continue;
    }
    requireLedgerEvidence(change.file);
  }

  return {
    mergeBase,
    head,
    baseAllowlist: validatedBase,
    headAllowlist: validatedHead,
    allowlist,
    ledgerChanged,
    ledgerEvidence: {
      changed: ledgerEvidence.changed,
      rows: ledgerEvidence.rows,
    },
    rule5Changes,
    measuredHead,
    comparison,
    errors,
    ok: errors.length === 0,
  };
};

/** @param {string} allowlistPath @param {Snapshot} snapshot */
const writeSnapshotAtomically = (allowlistPath, snapshot) => {
  fs.mkdirSync(path.dirname(allowlistPath), { recursive: true });
  const temporaryPath = `${allowlistPath}.tmp-${String(process.pid)}`;
  try {
    fs.writeFileSync(
      temporaryPath,
      serializeDivergenceSnapshot(snapshot),
      'utf8',
    );
    fs.renameSync(temporaryPath, allowlistPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
};

/** @param {RunOptions & Pins & {mergeBaseRef?:string|undefined,filePattern?:RegExp|null,rebaseAllowlist?:boolean|undefined,recordGrowth?:boolean|undefined}} options */
const writeDivergenceAllowlist = ({
  rootDir = process.cwd(),
  baseRef,
  upstreamRef,
  headRef,
  mergeBaseRef,
  pathspec,
  filePattern = DIVERGENCE_FILE_PATTERN,
  allowlistPath,
  rebaseAllowlist = false,
  recordGrowth = false,
  expectedBaseRef,
  expectedUpstreamRef,
} = {}) => {
  const repositoryRoot = resolveRepositoryTopLevel({ rootDir });
  const targetPath =
    allowlistPath ?? getCanonicalDivergenceAllowlistPath(repositoryRoot);
  const existingAllowlist = fs.existsSync(targetPath)
    ? readDivergenceAllowlist(targetPath, { rootDir: repositoryRoot })
    : null;

  if (existingAllowlist === null && !rebaseAllowlist) {
    throw new Error(
      `Refusing to create ${targetPath} without the explicit --rebase-divergence-allowlist reviewed re-record operation.`,
    );
  }
  const requestedBaseRef =
    baseRef ?? existingAllowlist?.baseRef ?? DEFAULT_DIVERGENCE_BASE_REF;
  if (existingAllowlist !== null && !rebaseAllowlist) {
    assertAllowlistBaseMatches({
      rootDir: repositoryRoot,
      baseRef: requestedBaseRef,
      allowlistBaseRef: existingAllowlist.baseRef,
      allowlistPath: targetPath,
      hint: 'Re-record at the recorded base, or use the reviewed --rebase-divergence-allowlist operation for a real audited-base transition.',
    });
  }

  const requestedPathspec =
    pathspec ?? existingAllowlist?.pathspec ?? DEFAULT_PATHSPEC;
  const validatedPathspec = validatePathspec(requestedPathspec);
  if (
    existingAllowlist !== null &&
    !rebaseAllowlist &&
    !arraysEqual(existingAllowlist.pathspec, validatedPathspec)
  ) {
    throw new Error(
      `Divergence scope mismatch: plain writes must retain ${JSON.stringify(
        existingAllowlist.pathspec,
      )}; use the reviewed --rebase-divergence-allowlist operation for a real scope transition.`,
    );
  }

  const resolvedBase = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: requestedBaseRef,
    label: 'Divergence writer base',
  });
  const requestedUpstreamRef =
    upstreamRef ??
    (rebaseAllowlist && Boolean(baseRef) ? requestedBaseRef : null) ??
    existingAllowlist?.upstreamRef ??
    resolvedBase;
  const resolvedUpstream = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: requestedUpstreamRef,
    label: 'Divergence writer upstream provenance',
  });
  if (Boolean(expectedBaseRef) && resolvedBase !== expectedBaseRef) {
    throw new Error(
      `Canonical audited base mismatch: expected ${expectedBaseRef}, received ${resolvedBase}.`,
    );
  }
  if (
    Boolean(expectedUpstreamRef) &&
    resolvedUpstream !== expectedUpstreamRef
  ) {
    throw new Error(
      `Canonical upstream provenance mismatch: expected ${expectedUpstreamRef}, received ${resolvedUpstream}.`,
    );
  }
  if (
    existingAllowlist !== null &&
    resolvedUpstream !== existingAllowlist.upstreamRef
  ) {
    throw new Error(
      `Divergence upstream provenance mismatch: writers must retain ${existingAllowlist.upstreamRef}; provenance transitions cannot reset divergence debt and need a separately reviewed identity-preserving carry-forward design.`,
    );
  }
  assertAncestor({
    rootDir: repositoryRoot,
    ancestorRef: resolvedBase,
    descendantRef: resolvedUpstream,
    label: 'Divergence writer upstream provenance ancestry mismatch',
  });
  const measured = measureDivergence({
    rootDir: repositoryRoot,
    baseRef: resolvedBase,
    upstreamRef: resolvedUpstream,
    headRef,
    pathspec: validatedPathspec,
    filePattern,
  });
  const snapshot = createDivergenceSnapshot({
    baseRef: resolvedBase,
    upstreamRef: resolvedUpstream,
    pathspec: validatedPathspec,
    files: measured.files,
  });
  const validatedSnapshot = validateDivergenceAllowlist(snapshot, {
    rootDir: repositoryRoot,
    source: 'candidate divergence allowlist',
  });
  const growth =
    existingAllowlist !== null
      ? compareDivergence({
          measuredFiles: validatedSnapshot.files,
          allowlistFiles: existingAllowlist.files,
        }).violations
      : validatedSnapshot.files.map(entry => ({
          reason: 'unallowlisted-divergence',
          file: entry.file,
          budgetHunks: 0,
          budgetChangedLines: 0,
          measuredHunks: entry.hunks,
          measuredChangedLines: entry.changedLines,
        }));

  if (growth.length > 0 && !recordGrowth && !rebaseAllowlist) {
    throw new Error(
      [
        `Refusing to write ${targetPath}: divergence budget growth requires the explicit --record-growth operation.`,
        'Offending entries:',
        ...growth.map(formatDivergenceGrowth),
        `The reviewed writer also requires --merge-base, --head, and a same-PR ${DIVERGENCE_LEDGER_REPO_PATH} change for each raised file.`,
      ].join('\n'),
    );
  }

  let governance = null;
  if (recordGrowth || rebaseAllowlist) {
    if (
      canonicalFsPath(targetPath) !==
      canonicalFsPath(getCanonicalDivergenceAllowlistPath(repositoryRoot))
    ) {
      throw new Error(
        'Reviewed growth/re-record operations may write only the canonical repository divergence allowlist.',
      );
    }
    if (!Boolean(mergeBaseRef) || !Boolean(headRef)) {
      throw new Error(
        'Reviewed growth/re-record operations require both --merge-base <commit> and --head <commit>.',
      );
    }
    const mergeBase = resolveRequiredCommitSha({
      rootDir: repositoryRoot,
      ref: mergeBaseRef,
      label: 'Writer merge-base',
    });
    const head = resolveRequiredCommitSha({
      rootDir: repositoryRoot,
      ref: headRef,
      label: 'Writer head',
    });
    if (measured.headRef !== head) {
      throw new Error(
        'Reviewed writes must measure the exact resolved --head commit.',
      );
    }
    const baseAtMerge = readDivergenceAllowlistAtRef({
      rootDir: repositoryRoot,
      ref: mergeBase,
      allowMissing: true,
      allowLegacyProvenance: true,
    });
    governance = evaluateDivergenceGovernance({
      rootDir: repositoryRoot,
      mergeBaseRef: mergeBase,
      headRef: head,
      baseAllowlist: baseAtMerge,
      headAllowlist: validatedSnapshot,
      expectedBaseRef,
      expectedUpstreamRef,
    });
    if (!governance.ok) {
      throw new Error(
        [
          `Refusing reviewed divergence allowlist write:`,
          ...governance.errors.map(error => `- ${error}`),
        ].join('\n'),
      );
    }
  }

  writeSnapshotAtomically(targetPath, validatedSnapshot);
  return {
    ...measured,
    allowlistPath: targetPath,
    growth,
    governance,
    snapshot: validatedSnapshot,
  };
};

/** @param {RunOptions} options */
const checkForkDivergence = ({
  rootDir = process.cwd(),
  baseRef,
  upstreamRef,
  headRef,
  pathspec,
  allowlistPath,
} = {}) => {
  const repositoryRoot = resolveRepositoryTopLevel({ rootDir });
  const canonicalAllowlist =
    allowlistPath ?? getCanonicalDivergenceAllowlistPath(repositoryRoot);
  const allowlist = readDivergenceAllowlist(canonicalAllowlist, {
    rootDir: repositoryRoot,
  });
  assertPathspecMatches({
    recordedPathspec: allowlist.pathspec,
    requestedPathspec: pathspec,
  });
  const resolvedBase = assertAllowlistBaseMatches({
    rootDir: repositoryRoot,
    baseRef: baseRef ?? allowlist.baseRef,
    allowlistBaseRef: allowlist.baseRef,
    allowlistPath: canonicalAllowlist,
    hint: 'Use the recorded base; use --head to select a committed target tree.',
  });
  const resolvedUpstream = resolveRequiredCommitSha({
    rootDir: repositoryRoot,
    ref: upstreamRef ?? allowlist.upstreamRef,
    label: 'Divergence run upstream provenance',
  });
  if (resolvedUpstream !== allowlist.upstreamRef) {
    throw new Error(
      `Divergence upstream provenance mismatch: run provenance ${resolvedUpstream} is not the reviewed provenance recorded in ${canonicalAllowlist}: ${allowlist.upstreamRef}.`,
    );
  }
  const measured = measureDivergence({
    rootDir: repositoryRoot,
    baseRef: resolvedBase,
    upstreamRef: resolvedUpstream,
    headRef,
    pathspec: allowlist.pathspec,
    filePattern: DIVERGENCE_FILE_PATTERN,
  });
  const comparison = compareDivergence({
    measuredFiles: measured.files,
    allowlistFiles: allowlist.files,
    completeScope: true,
  });
  const violationCount = comparison.violations.length;
  const shrunkCount = comparison.shrunk.length;
  const clearedCount = comparison.cleared.length;
  return {
    baseRef: resolvedBase,
    upstreamRef: measured.upstreamRef,
    headRef: measured.headRef,
    pathspec: allowlist.pathspec,
    allowlistPath: canonicalAllowlist,
    measuredFiles: measured.totalFiles,
    measuredHunks: measured.totalHunks,
    measuredChangedLines: measured.totalChangedLines,
    allowlistFiles: allowlist.totalFiles,
    allowlistChangedLines: allowlist.totalChangedLines,
    violationCount,
    shrunkCount,
    clearedCount,
    violations: sampleDivergenceEntries(comparison.violations),
    shrunk: sampleDivergenceEntries(comparison.shrunk),
    cleared: sampleDivergenceEntries(comparison.cleared),
    ok: comparison.ok,
  };
};

/** @param {Growth} violation */
const formatDivergenceViolation = violation => {
  const label =
    violation.reason === 'unallowlisted-divergence'
      ? 'no recorded budget'
      : `budget ${String(violation.budgetHunks)} hunks / ${String(
          violation.budgetChangedLines,
        )} lines`;
  return `- ${violation.file}: ${label}, measured ${String(
    violation.measuredHunks,
  )} hunks / ${String(violation.measuredChangedLines)} lines (${violation.reason})`;
};

/** @param {Growth} entry */
const formatDivergenceGrowth = entry =>
  entry.reason === 'unallowlisted-divergence'
    ? `- ${entry.file}: added at ${String(entry.measuredHunks)} hunks / ${String(
        entry.measuredChangedLines,
      )} lines`
    : `- ${entry.file}: budget ${String(entry.budgetHunks)} hunks / ${String(
        entry.budgetChangedLines,
      )} lines -> ${String(entry.measuredHunks)} hunks / ${String(
        entry.measuredChangedLines,
      )} lines (${entry.reason})`;

/** @param {Delta} entry */
const formatShrinkHint = entry =>
  `- ${entry.file}: budget ${String(entry.budgetHunks)} hunks / ${String(
    entry.budgetChangedLines,
  )} lines -> now ${String(entry.measuredHunks)} hunks / ${String(
    entry.measuredChangedLines,
  )} lines`;

/** @param {ReturnType<typeof checkForkDivergence>} report */
const formatDivergenceReport = report => {
  const range = Boolean(report.headRef)
    ? `${report.upstreamRef ?? report.baseRef}..${report.headRef}`
    : `${report.upstreamRef ?? report.baseRef}..worktree`;
  const lines = [
    `[ultramodern-divergence] audited ownership at ${report.baseRef}; diffed reviewed upstream provenance ${range} over recorded scope ${JSON.stringify(
      report.pathspec ?? DEFAULT_PATHSPEC,
    )}`,
    `[ultramodern-divergence] measured=${String(
      report.measuredFiles,
    )} files / ${String(report.measuredHunks)} hunks / ${String(
      report.measuredChangedLines,
    )} lines; allowlist=${String(report.allowlistFiles)} files / ${String(
      report.allowlistChangedLines,
    )} lines; violations=${String(
      report.violationCount ?? report.violations.length,
    )}`,
  ];
  const violationCount = report.violationCount ?? report.violations.length;
  if (violationCount > 0) {
    lines.push(
      '',
      'Fork divergence grew inside upstream-owned files:',
      ...report.violations.map(formatDivergenceViolation),
      ...(violationCount > report.violations.length
        ? [
            `- ... ${String(
              violationCount - report.violations.length,
            )} additional violation(s) omitted from this bounded sample`,
          ]
        : []),
      '',
      ...TWO_BUCKET_RULE,
    );
  }
  if (violationCount === 0 && report.shrunk.length > 0) {
    lines.push(
      '',
      `Divergence shrank in ${String(
        report.shrunk.length,
      )} file(s); re-run with --write-divergence-allowlist to lock in the smaller budget:`,
      ...report.shrunk.slice(0, 20).map(formatShrinkHint),
    );
  }
  if (report.cleared.length > 0) {
    lines.push(
      '',
      `${String(
        report.cleared.length,
      )} fully measured allowlisted file(s) no longer diverge; drop their entries with --write-divergence-allowlist:`,
      ...report.cleared.slice(0, 20).map(entry => `- ${entry.file}`),
    );
  }
  if (violationCount === 0) {
    lines.push('', 'No new fork divergence inside upstream-owned files.');
  }
  return lines.join('\n');
};

const SELF_TEST_PATCH = [
  'diff --git a/packages/runtime/src/kept.ts b/packages/runtime/src/kept.ts',
  'index 1111111..2222222 100644',
  '--- a/packages/runtime/src/kept.ts',
  '+++ b/packages/runtime/src/kept.ts',
  '@@ -1 +1 @@',
  '-export const value = 1;',
  '+export const value = 2;',
  '@@ -10,0 +11,2 @@',
  '+// fork note',
  '+export const extra = 3;',
  'diff --git a/packages/runtime/src/skipped.md b/packages/runtime/src/skipped.md',
  'index 3333333..4444444 100644',
  '--- a/packages/runtime/src/skipped.md',
  '+++ b/packages/runtime/src/skipped.md',
  '@@ -1 +1 @@',
  '-docs',
  '+docs changed',
  'diff --git a/packages/runtime/src/removed.ts b/packages/runtime/src/removed.ts',
  'deleted file mode 100644',
  'index 5555555..0000000',
  '--- a/packages/runtime/src/removed.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-export const gone = 1;',
  '-export const alsoGone = 2;',
  '',
].join('\n');

const runSelfTest = () => {
  /** @type {{name:string,pass:boolean,detail:string}[]} */
  const results = [];
  /** @param {string} name @param {boolean} pass @param {string} detail */
  const record = (name, pass, detail) => results.push({ name, pass, detail });
  const parsed = parseDivergenceDiff(SELF_TEST_PATCH);
  const byFile = new Map(parsed.map(entry => [entry.file, entry]));
  record(
    'parser: every upstream-owned package file is counted',
    parsed.length === 3 &&
      byFile.has('packages/runtime/src/kept.ts') &&
      byFile.has('packages/runtime/src/removed.ts') &&
      byFile.has('packages/runtime/src/skipped.md'),
    parsed.map(entry => entry.file).join(','),
  );
  const kept = byFile.get('packages/runtime/src/kept.ts');
  record(
    'parser: hunk and changed-line counts exclude diff headers',
    kept !== undefined &&
      kept.hunks === 2 &&
      kept.addedLines === 3 &&
      kept.removedLines === 1 &&
      kept.changedLines === 4,
    JSON.stringify(kept),
  );
  const removed = byFile.get('packages/runtime/src/removed.ts');
  record(
    'parser: deleted upstream file resolves its old path',
    removed !== undefined && removed.hunks === 1 && removed.changedLines === 2,
    JSON.stringify(removed),
  );
  const budget = [
    { file: 'packages/runtime/src/kept.ts', hunks: 2, changedLines: 4 },
    { file: 'packages/runtime/src/removed.ts', hunks: 1, changedLines: 2 },
    { file: 'packages/runtime/src/skipped.md', hunks: 1, changedLines: 2 },
  ];
  const green = compareDivergence({
    measuredFiles: parsed,
    allowlistFiles: budget,
  });
  record(
    'budget: unchanged divergence passes',
    green.ok,
    JSON.stringify(green),
  );
  const grown = compareDivergence({
    measuredFiles: parsed.map(entry =>
      entry.file === 'packages/runtime/src/kept.ts'
        ? { ...entry, changedLines: entry.changedLines + 6 }
        : entry,
    ),
    allowlistFiles: budget,
  });
  record(
    'budget: line growth fails',
    !grown.ok && grown.violations[0]?.reason === 'line-budget-exceeded',
    JSON.stringify(grown),
  );
  const newFile = compareDivergence({
    measuredFiles: parsed,
    allowlistFiles: budget.filter(
      entry => entry.file !== 'packages/runtime/src/removed.ts',
    ),
  });
  record(
    'budget: unallowlisted upstream divergence fails',
    !newFile.ok && newFile.violations[0]?.reason === 'unallowlisted-divergence',
    JSON.stringify(newFile),
  );
  const extraHunk = compareDivergence({
    measuredFiles: [
      { file: 'packages/runtime/src/kept.ts', hunks: 3, changedLines: 4 },
    ],
    allowlistFiles: [
      { file: 'packages/runtime/src/kept.ts', hunks: 2, changedLines: 4 },
    ],
  });
  record(
    'budget: equal-line hunk growth fails',
    !extraHunk.ok && extraHunk.violations[0]?.reason === 'hunk-budget-exceeded',
    JSON.stringify(extraHunk),
  );
  const shrunk = compareDivergence({
    measuredFiles: [
      { file: 'packages/runtime/src/kept.ts', hunks: 1, changedLines: 2 },
    ],
    allowlistFiles: [
      { file: 'packages/runtime/src/kept.ts', hunks: 2, changedLines: 4 },
    ],
  });
  record(
    'budget: componentwise shrink passes',
    shrunk.ok && shrunk.shrunk.length === 1,
    JSON.stringify(shrunk),
  );
  const partial = compareDivergence({
    measuredFiles: [],
    allowlistFiles: budget,
  });
  record(
    'budget: incomplete measurements never claim clears',
    partial.cleared.length === 0,
    JSON.stringify(partial),
  );
  return { ok: results.every(entry => entry.pass), results };
};

module.exports = {
  DEFAULT_DIVERGENCE_ALLOWLIST_PATH,
  DEFAULT_DIVERGENCE_ALLOWLIST_REPO_PATH,
  DEFAULT_DIVERGENCE_BASE_REF,
  DEFAULT_UPSTREAM_PROVENANCE_REF,
  DEFAULT_PATHSPEC,
  DIVERGENCE_FILE_PATTERN,
  DIVERGENCE_LEDGER_REPO_PATH,
  DIVERGENCE_SCHEMA_VERSION,
  FORK_OWNED_PACKAGE_ROOTS,
  SELF_TEST_PATCH,
  TWO_BUCKET_RULE,
  assertAllowlistBaseMatches,
  assertPathspecMatches,
  buildDiffArgs,
  checkAllowlistGovernance,
  checkForkDivergence: operationEntry(checkForkDivergence),
  checkLedgerChanged,
  buildProvenanceOwnership: operationEntry(buildProvenanceOwnership),
  parseNameStatus,
  buildOwnershipMap: operationEntry(buildOwnershipMap),
  collectLedgerEvidence,
  compareDivergence,
  createDivergenceSnapshot,
  evaluateDivergenceGovernance: operationEntry(evaluateDivergenceGovernance),
  formatDivergenceGrowth,
  formatDivergenceReport,
  formatDivergenceViolation,
  getCanonicalDivergenceAllowlistPath,
  measureDivergence: operationEntry(measureDivergence),
  measureRule5Changes: operationEntry(measureRule5Changes),
  parseDivergenceDiff,
  parseLedgerEvidenceRows,
  renderLedgerEvidence,
  validateLedgerEvidenceForFile,
  validateLedgerDocument,
  readDivergenceAllowlist: operationEntry(readDivergenceAllowlist),
  readDivergenceAllowlistAtRef: operationEntry(readDivergenceAllowlistAtRef),
  resolveCommitSha,
  resolveRepositoryTopLevel,
  runDivergenceOperation,
  runSelfTest,
  serializeDivergenceSnapshot,
  validateDivergenceAllowlist: operationEntry(validateDivergenceAllowlist),
  validatePathspec,
  writeDivergenceAllowlist: operationEntry(writeDivergenceAllowlist),
};
