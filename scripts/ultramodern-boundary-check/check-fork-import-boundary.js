#!/usr/bin/env node

const path = require('node:path');
const { parseArgs } = require('node:util');

const {
  DEFAULT_BASE_REF,
  checkForkImportBoundary,
  formatBoundaryReport,
  writeAllowlist,
} = require('./checker');

const {
  DEFAULT_DIVERGENCE_BASE_REF,
  DEFAULT_UPSTREAM_PROVENANCE_REF,
  checkForkDivergence,
  evaluateDivergenceGovernance,
  formatDivergenceGrowth,
  formatDivergenceReport,
  getCanonicalDivergenceAllowlistPath,
  readDivergenceAllowlistAtRef,
  resolveCommitSha,
  resolveRepositoryTopLevel,
  runDivergenceOperation,
  runSelfTest,
  validateLedgerDocument,
  writeDivergenceAllowlist,
} = require('./divergence');

const MODES = Object.freeze([
  'all',
  'imports',
  'divergence',
  'allowlist-governance',
]);

/** @param {string[]} argv */
const parseCliArgs = argv =>
  parseArgs({
    args: argv,
    strict: true,
    options: {
      'base-ref': { type: 'string' },
      allowlist: { type: 'string' },
      root: { type: 'string' },
      'write-allowlist': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      mode: { type: 'string', default: 'all' },
      base: { type: 'string' },
      head: { type: 'string' },
      'merge-base': { type: 'string' },
      pathspec: { type: 'string', multiple: true },
      'divergence-allowlist': { type: 'string' },
      'write-divergence-allowlist': { type: 'boolean', default: false },
      'record-growth': { type: 'boolean', default: false },
      'rebase-divergence-allowlist': { type: 'boolean', default: false },
      'self-test': { type: 'boolean', default: false },
    },
  }).values;

const printSelfTest = () => {
  const { ok, results } = runSelfTest();
  const lines = results.map(
    result =>
      `[ultramodern-boundary:self-test] ${result.pass ? 'ok' : 'FAIL'} - ${
        result.name
      }${result.pass ? '' : ` :: ${result.detail}`}`,
  );
  const passed = results.filter(result => result.pass).length;
  lines.push(
    `[ultramodern-boundary:self-test] ${String(passed)}/${String(
      results.length,
    )} checks passed`,
  );
  process.stdout.write(`${lines.join('\n')}\n`);
  return ok;
};

/** @param {ReturnType<typeof parseCliArgs>} args */
const assertNoVerificationOverrides = args => {
  /** @type {Array<[keyof typeof args, string]>} */
  const rejected = [
    ['root', '--root'],
    ['base-ref', '--base-ref'],
    ['allowlist', '--allowlist'],
    ['base', '--base'],
    ['pathspec', '--pathspec'],
    ['divergence-allowlist', '--divergence-allowlist'],
  ];
  for (const [key, flag] of rejected) {
    if (args[key] !== undefined) {
      throw new Error(
        `${flag} is not accepted in verification modes. Run from the repository top level and use the checked-in divergence allowlist's recorded scope.`,
      );
    }
  }
};

/** @param {ReturnType<typeof evaluateDivergenceGovernance>} governance */
const printGovernance = governance => {
  const { allowlist, ledgerChanged, rule5Changes } = governance;
  const lines = [];
  if (allowlist.growth.length > 0) {
    lines.push(
      `[ultramodern-divergence-governance] ${
        ledgerChanged ? 'ledger-backed' : 'unledgered'
      } allowlist growth:`,
    );
    for (const entry of allowlist.growth) {
      lines.push(
        `[ultramodern-divergence-governance] ${formatDivergenceGrowth(entry)}`,
      );
    }
  } else if (allowlist.transition) {
    lines.push(
      '[ultramodern-divergence-governance] reviewed initial/base/scope allowlist transition.',
    );
  } else {
    lines.push(
      '[ultramodern-divergence-governance] allowlist is shrink-only relative to the PR merge-base.',
    );
  }

  for (const change of rule5Changes) {
    const disposition = change.genuineShrink
      ? 'genuine shrink'
      : `${String(change.changedLines)} PR lines${
          change.renamed ? ', rename-governed' : ''
        }`;
    lines.push(
      `[ultramodern-divergence-governance] Rule 5 ${change.file}: ${disposition}`,
    );
  }
  process.stdout.write(`${lines.join('\n')}\n`);

  if (!governance.ok) {
    for (const error of governance.errors) {
      process.stderr.write(`[ultramodern-divergence-governance] ${error}\n`);
    }
    process.exitCode = 1;
  }
};

const main = () => {
  const args = parseCliArgs(process.argv.slice(2));
  if (!MODES.includes(args.mode)) {
    throw new Error(
      `Unknown --mode ${args.mode}; expected one of ${MODES.join(', ')}`,
    );
  }

  if (args['self-test']) {
    if (!printSelfTest()) {
      process.exitCode = 1;
    }
    return;
  }

  const writingDivergence = args['write-divergence-allowlist'];
  if (
    args.mode === 'allowlist-governance' &&
    (writingDivergence ||
      args['write-allowlist'] ||
      args['record-growth'] ||
      args['rebase-divergence-allowlist'])
  ) {
    throw new Error(
      '--mode allowlist-governance is verification-only and rejects every writer option.',
    );
  }
  const verificationMode =
    !writingDivergence &&
    !args['write-allowlist'] &&
    (args.mode === 'all' ||
      args.mode === 'imports' ||
      args.mode === 'divergence' ||
      args.mode === 'allowlist-governance');
  if (verificationMode) {
    assertNoVerificationOverrides(args);
  }

  const requestedRoot = path.resolve(args.root ?? process.cwd());
  const rootDir = resolveRepositoryTopLevel({ rootDir: requestedRoot });
  const canonicalDivergenceAllowlistPath =
    getCanonicalDivergenceAllowlistPath(rootDir);
  const canonicalRefsAvailable = Boolean(
    resolveCommitSha({ rootDir, ref: DEFAULT_DIVERGENCE_BASE_REF }),
  );
  const expectedBaseRef = canonicalRefsAvailable
    ? DEFAULT_DIVERGENCE_BASE_REF
    : undefined;
  const expectedUpstreamRef = canonicalRefsAvailable
    ? DEFAULT_UPSTREAM_PROVENANCE_REF
    : undefined;

  if (args.mode === 'allowlist-governance') {
    if (args['merge-base'] === undefined || args['merge-base'] === '') {
      throw new Error(
        '--mode allowlist-governance requires --merge-base <commit>',
      );
    }
    if (args.head === undefined || args.head === '') {
      throw new Error('--mode allowlist-governance requires --head <commit>');
    }
    const baseAllowlist = readDivergenceAllowlistAtRef({
      rootDir,
      ref: args['merge-base'],
      allowMissing: true,
      allowLegacyProvenance: true,
    });
    const headAllowlist = readDivergenceAllowlistAtRef({
      rootDir,
      ref: args.head,
      allowMissing: false,
    });
    const governance = evaluateDivergenceGovernance({
      rootDir,
      mergeBaseRef: args['merge-base'],
      headRef: args.head,
      baseAllowlist,
      headAllowlist,
      expectedBaseRef,
      expectedUpstreamRef,
    });
    printGovernance(governance);
    return;
  }

  if (args['record-growth'] && !writingDivergence) {
    throw new Error('--record-growth requires --write-divergence-allowlist.');
  }
  if (args['rebase-divergence-allowlist'] && !writingDivergence) {
    throw new Error(
      '--rebase-divergence-allowlist requires --write-divergence-allowlist.',
    );
  }

  const allowlistPath = path.resolve(
    args.allowlist ??
      path.join(rootDir, 'scripts/ultramodern-boundary-check/allowlist.json'),
  );
  const divergenceAllowlistPath =
    args['divergence-allowlist'] !== undefined &&
    args['divergence-allowlist'] !== ''
      ? path.resolve(args['divergence-allowlist'])
      : canonicalDivergenceAllowlistPath;

  if (args['write-allowlist']) {
    const report = writeAllowlist({
      rootDir,
      baseRef: args['base-ref'] ?? DEFAULT_BASE_REF,
      allowlistPath,
    });
    process.stdout.write(
      `[ultramodern-boundary] wrote ${allowlistPath} with ${String(
        report.violations.length,
      )} current violations from ${String(report.scannedFiles)} files\n`,
    );
    if (!writingDivergence) {
      return;
    }
  }

  if (writingDivergence) {
    const report = writeDivergenceAllowlist({
      rootDir,
      baseRef: args.base,
      headRef: args.head,
      mergeBaseRef: args['merge-base'],
      pathspec: args.pathspec,
      allowlistPath: divergenceAllowlistPath,
      rebaseAllowlist: args['rebase-divergence-allowlist'],
      recordGrowth: args['record-growth'],
      expectedBaseRef,
      expectedUpstreamRef,
    });
    if (report.growth.length > 0) {
      process.stderr.write(
        `[ultramodern-divergence] reviewed growth is raising ${String(
          report.growth.length,
        )} budget(s), each independently checked against its PR delta and ledger evidence:\n`,
      );
      for (const entry of report.growth) {
        process.stderr.write(
          `[ultramodern-divergence] GROWTH ${formatDivergenceGrowth(entry)}\n`,
        );
      }
    }
    process.stdout.write(
      `[ultramodern-divergence] wrote ${divergenceAllowlistPath} with ${String(
        report.totalFiles,
      )} upstream-owned files / ${String(report.totalHunks)} hunks / ${String(
        report.totalChangedLines,
      )} changed lines\n`,
    );
    return;
  }

  const runImports = args.mode === 'all' || args.mode === 'imports';
  const runDivergence = args.mode === 'all' || args.mode === 'divergence';
  if (runDivergence) validateLedgerDocument({ rootDir, headRef: args.head });
  const importReport = runImports
    ? checkForkImportBoundary({
        rootDir,
        baseRef: args['base-ref'] ?? DEFAULT_BASE_REF,
        allowlistPath,
        headRef: args.head,
      })
    : null;
  const divergenceReport = runDivergence
    ? checkForkDivergence({
        rootDir,
        baseRef: expectedBaseRef,
        upstreamRef: expectedUpstreamRef,
        headRef: args.head,
        allowlistPath: canonicalDivergenceAllowlistPath,
      })
    : null;

  if (args.json) {
    const report = JSON.stringify(
      {
        mode: args.mode,
        imports: importReport,
        divergence: divergenceReport,
      },
      null,
      2,
    );
    process.stdout.write(`${report}\n`);
  } else {
    const sections = [];
    if (importReport !== null) {
      sections.push(formatBoundaryReport(importReport));
    }
    if (divergenceReport !== null) {
      sections.push(formatDivergenceReport(divergenceReport));
    }
    process.stdout.write(`${sections.join('\n\n')}\n`);
  }

  if (
    (importReport !== null && !importReport.ok) ||
    (divergenceReport !== null && !divergenceReport.ok)
  ) {
    process.exitCode = 1;
  }
};

try {
  runDivergenceOperation(main);
} catch (cause) {
  const error =
    cause instanceof Error ? cause : new Error(String(cause), { cause });
  process.stderr.write(`[ultramodern-boundary] ${error.message}\n`);
  process.exitCode = 1;
}
