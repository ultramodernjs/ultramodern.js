const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { SUPERAPP_READINESS_DIMENSIONS } = require('../../lib/artifact-schema');

const repoRoot = path.resolve(__dirname, '../../..');
const scriptPath = path.join(
  repoRoot,
  'scripts/superapp-certification/generate-readiness-report.js',
);

const makeTempDir = () =>
  fs.mkdtempSync(path.join(os.tmpdir(), 'superapp-readiness-'));

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>} summary
 */
function generateReport(t, summary) {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const inputDir = path.join(root, 'input');
  const outDir = path.join(root, 'out');
  const summaryDir = path.join(inputDir, 'artifact');
  const summaryPath = path.join(summaryDir, 'summary.json');
  fs.mkdirSync(summaryDir, { recursive: true });
  fs.writeFileSync(
    summaryPath,
    JSON.stringify({ schemaVersion: 1, ...summary }),
  );

  const result = spawnSync(
    process.execPath,
    [scriptPath, '--input-dir', inputDir, '--out-dir', outDir],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  /** @type {{ readiness: { overallStatus: string, dimensions: Record<string, { status: string, evidence: string[] }> }, evidence: { id: string, status: string, dimensions: string[], reason?: string, parentId?: string, source: string, detail: unknown }[] }} */
  const report = JSON.parse(
    fs.readFileSync(path.join(outDir, 'latest.json'), 'utf8'),
  );
  return { report, summaryPath };
}

test('warnings across all dimensions give provisional readiness', t => {
  const { report } = generateReport(t, {
    suite: 'custom-artifact',
    status: 'warning',
    dimensions: [...SUPERAPP_READINESS_DIMENSIONS, 'not-a-dimension'],
  });
  assert.equal(report.readiness.overallStatus, 'provisional');
  for (const dimension of SUPERAPP_READINESS_DIMENSIONS) {
    assert.equal(report.readiness.dimensions[dimension]?.status, 'warning');
  }
  const artifact = report.evidence.find(item => item.id === 'custom-artifact');
  assert.ok(artifact);
  assert.equal(artifact.status, 'warning');
  assert.deepEqual(artifact.dimensions, SUPERAPP_READINESS_DIMENSIONS);
});

test('nested skips override warnings only for affected dimensions', t => {
  const skippedReason =
    'Cloudflare deploy proof skipped because --deploy-cloudflare was not provided.';
  const { report, summaryPath } = generateReport(t, {
    suite: 'ultramodern-published-create-proof',
    dimensions: ['integration', 'browser', 'module-federation'],
    status: 'warning',
    evidence: [
      {
        id: 'cloudflare-deploy-proof',
        dimensions: ['integration', 'browser'],
        status: 'skipped',
        reason: skippedReason,
        detail: {
          deployCloudflare: false,
          requiredFlag: '--deploy-cloudflare',
        },
      },
    ],
  });
  const nested = report.evidence.find(
    item => item.id === 'cloudflare-deploy-proof',
  );
  assert.ok(nested);
  assert.equal(nested.status, 'skipped');
  assert.equal(nested.reason, skippedReason);
  assert.equal(nested.parentId, 'ultramodern-published-create-proof');
  assert.equal(nested.source, path.relative(repoRoot, summaryPath));
  assert.deepEqual(nested.dimensions, ['integration', 'browser']);
  assert.deepEqual(nested.detail, {
    deployCloudflare: false,
    requiredFlag: '--deploy-cloudflare',
  });
  assert.equal(report.readiness.dimensions['integration']?.status, 'skipped');
  assert.equal(report.readiness.dimensions['browser']?.status, 'skipped');
  assert.equal(
    report.readiness.dimensions['module-federation']?.status,
    'warning',
  );
  assert.ok(
    report.readiness.dimensions['integration']?.evidence.includes(
      'cloudflare-deploy-proof',
    ),
  );
});

test('certification runner fails loudly when a certification command fails', () => {
  const root = makeTempDir();
  const binDir = path.join(root, 'bin');
  const outDir = path.join(root, 'failure');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'pnpm'), '#!/bin/sh\nexit 23\n');
  fs.chmodSync(path.join(binDir, 'pnpm'), 0o755);
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(path.dirname(scriptPath), 'run-superapp-certification.js'),
        '--skip-upstream-drift',
        '--out-dir',
        outDir,
      ],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          CI: 'true',
          PATH: `${binDir}${path.delimiter}${process.env['PATH'] || ''}`,
        },
      },
    );

    assert.equal(result.status, 1, result.stderr || result.stdout);
    /** @type {{ status: string, qualified: boolean, commands: { exitCode: number }[], qualification: { reasons: string[] } }} */
    const summary = JSON.parse(
      fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'),
    );
    assert.equal(summary.status, 'failed');
    assert.equal(summary.qualified, false);
    assert.ok(summary.commands.some(command => command.exitCode === 23));
    assert.ok(
      summary.qualification.reasons.includes('certification-command-failed'),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
