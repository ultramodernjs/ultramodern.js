const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { findings } = require('./rules.cjs');

/** @param {...string} args */
function git(...args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

/** @param {string} file */
function isTest(file) {
  return (
    /\.[cm]?[jt]sx?$/u.test(file) &&
    (/(?:^|\/)(?:tests?|__tests__|e2e)\//u.test(file) ||
      /\.(?:test|spec|e2e|smoke)\.[cm]?[jt]sx?$/u.test(file))
  );
}

/** @param {string} base */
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
    if (status === undefined || oldFile === undefined)
      throw new Error('Incomplete git diff record');
    const file = status.startsWith('R') ? changes[i++] : oldFile;
    if (file === undefined) throw new Error('Missing rename destination');
    if (!isTest(file)) continue;
    /** @type {Map<string, number>} */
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
      const count = previous.get(key) ?? 0;
      if (count > 0) {
        previous.set(key, count - 1);
      } else {
        violations.push(`${file}:${line}: ${rule}: ${message}`);
      }
    }
  }
  return violations;
}

try {
  const [flag, ref, ...rest] = process.argv.slice(2);
  if (flag !== '--base' || ref === undefined || ref === '' || rest.length !== 0)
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
  if (violations.length > 0) {
    console.error(violations.join('\n'));
    process.exitCode = 1;
  }
} catch (cause) {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  console.error(error.message);
  process.exitCode = 2;
}
