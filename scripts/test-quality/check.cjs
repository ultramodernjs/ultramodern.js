const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { findings } = require('./rules.cjs');

function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function isTest(file) {
  return (
    /\.[cm]?[jt]sx?$/u.test(file) &&
    (/(?:^|\/)(?:tests?|__tests__|e2e)\//u.test(file) ||
      /\.(?:test|spec|e2e|smoke)\.[cm]?[jt]sx?$/u.test(file))
  );
}

function addedFindings(base) {
  const changes = git(
    'diff',
    '--name-status',
    '-z',
    '--find-renames',
    '--diff-filter=AMRT',
    base,
    '--',
  ).split('\0');
  const violations = [];
  for (let i = 0; i < changes.length - 1; ) {
    const status = changes[i++];
    const oldFile = changes[i++];
    const file = status.startsWith('R') ? changes[i++] : oldFile;
    if (!isTest(file)) continue;
    const previous = new Map();
    if (status !== 'A' && isTest(oldFile)) {
      for (const { rule, fingerprint } of findings(
        oldFile,
        git('show', `${base}:${oldFile}`),
      )) {
        const key = `${rule}:${fingerprint}`;
        previous.set(key, (previous.get(key) ?? 0) + 1);
      }
    }
    for (const { rule, fingerprint, line, message } of findings(
      file,
      readFileSync(file, 'utf8'),
    )) {
      const key = `${rule}:${fingerprint}`;
      if (previous.get(key) > 0) {
        previous.set(key, previous.get(key) - 1);
      } else {
        violations.push(`${file}:${line}: ${rule}: ${message}`);
      }
    }
  }
  return violations;
}

try {
  const [flag, ref, ...rest] = process.argv.slice(2);
  if (flag !== '--base' || !ref || rest.length)
    throw new Error(
      'Usage: node scripts/test-quality/check.cjs --base <git-ref>',
    );
  const base = git(
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${ref}^{commit}`,
  ).trim();
  const violations = addedFindings(base);
  if (violations.length) {
    console.error(violations.join('\n'));
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
