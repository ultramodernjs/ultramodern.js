const fs = require('fs');
const path = require('path');
const { ensureSchemaVersion, readJsonFile } = require('../lib/validation-kit');

const SCHEMA_VERSION = 1;
const DEFAULT_SCAN_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const DEFAULT_IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.turbo',
  '.nx',
  'node_modules',
  'dist',
  'lib',
  'build',
  'coverage',
]);

/** @param {string} pattern */
const toRegex = pattern => {
  try {
    return new RegExp(pattern);
  } catch (error) {
    throw new Error(
      `Invalid regex pattern "${pattern}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

/** @param {string} targetPath
 * @param {readonly string[]} extensions */
const walkFiles = (targetPath, extensions) => {
  const resolvedPath = path.resolve(targetPath);
  if (!fs.existsSync(resolvedPath)) {
    return [];
  }
  const stat = fs.statSync(resolvedPath);
  if (stat.isFile()) {
    return extensions.includes(path.extname(resolvedPath))
      ? [resolvedPath]
      : [];
  }
  if (!stat.isDirectory()) {
    return [];
  }

  /** @type {string[]} */
  const files = [];
  const queue = [resolvedPath];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) {
      continue;
    }

    const entries = fs.readdirSync(current, { withFileTypes: true });
    entries.forEach(entry => {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!DEFAULT_IGNORED_DIRECTORIES.has(entry.name)) {
          queue.push(fullPath);
        }
        return;
      }

      if (extensions.includes(path.extname(entry.name))) {
        files.push(fullPath);
      }
    });
  }

  return files;
};

/** @param {string} content */
const extractImportSpecifiers = content => {
  const specifiers = [];
  const pattern =
    /\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|\bexport\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
  let match = pattern.exec(content);
  while (match !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (value !== undefined) {
      specifiers.push(value);
    }
    match = pattern.exec(content);
  }
  return specifiers;
};

/**
 * @typedef {{id:string, roots:string[], bannedImportPatterns:string[]}} Guard
 * @typedef {{type:string, guardId:string, message:string, filePath?:string, manifestPath?:string, specifier?:string, pattern?:string}} Violation
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
const isStringList = value =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

/**
 * @param {unknown} profile
 * @returns {asserts profile is {importGuards:Guard[],scanExtensions?:string[]}}
 */
function validateProfileShape(profile) {
  if (!isRecord(profile)) {
    throw new Error('Boundary guard profile must be a JSON object');
  }

  ensureSchemaVersion({
    actual: profile['schemaVersion'],
    expected: SCHEMA_VERSION,
    label: 'boundary guard profile',
  });

  if (!Array.isArray(profile['importGuards'])) {
    throw new Error('Boundary guard profile importGuards must be an array');
  }

  /** @type {unknown[]} */
  const guards = profile['importGuards'];
  guards.forEach((guard, index) => {
    if (!isRecord(guard)) {
      throw new Error(`importGuards[${String(index)}] must be an object`);
    }
    const { id, roots, bannedImportPatterns } = guard;
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error(`importGuards[${String(index)}].id must be non-empty`);
    }
    if (!isStringList(roots)) {
      throw new Error(`importGuards[${String(index)}].roots must be an array`);
    }
    if (!isStringList(bannedImportPatterns)) {
      throw new Error(
        `importGuards[${String(index)}].bannedImportPatterns must be an array`,
      );
    }
  });
  if (
    profile['scanExtensions'] !== undefined &&
    !isStringList(profile['scanExtensions'])
  ) {
    throw new Error(
      'Boundary guard profile scanExtensions must be an array of strings',
    );
  }
}

/** @param {{importGuards:Guard[],rootDir:string,scanExtensions?:string[]}} options */
const validateImportGuards = ({
  importGuards,
  rootDir,
  scanExtensions = DEFAULT_SCAN_EXTENSIONS,
}) => {
  /** @type {Violation[]} */
  const violations = [];
  const inspectedFiles = [];

  importGuards.forEach(guard => {
    const patterns = guard.bannedImportPatterns.map(source => ({
      source,
      pattern: toRegex(source),
    }));
    guard.roots.forEach(rootPath => {
      const resolvedRoot = path.resolve(rootDir, rootPath);
      if (!fs.existsSync(resolvedRoot)) {
        violations.push({
          type: 'import-guard-config',
          guardId: guard.id,
          message: `Configured root does not exist: ${resolvedRoot}`,
        });
        return;
      }

      const files = walkFiles(resolvedRoot, scanExtensions);
      files.forEach(filePath => {
        inspectedFiles.push(filePath);
        const content = fs.readFileSync(filePath, 'utf8');
        const imports = extractImportSpecifiers(content);
        imports.forEach(specifier => {
          patterns.forEach(({ pattern, source }) => {
            if (pattern.test(specifier)) {
              violations.push({
                type: 'import-guard',
                guardId: guard.id,
                filePath,
                specifier,
                pattern: source,
                message: `Import "${specifier}" matches banned pattern "${source}"`,
              });
            }
          });
        });
      });
    });
  });

  return {
    inspectedFiles: inspectedFiles.length,
    violations,
  };
};

/** @param {{section:string,violations:Violation[]}[]} sections */
const flattenViolations = sections =>
  sections.flatMap(section =>
    section.violations.map(violation => ({
      ...violation,
      section: section.section,
    })),
  );

/** @param {(Violation & {section:string})[]} violations */
const formatViolations = violations =>
  violations
    .map(violation => {
      const location =
        violation.filePath ||
        violation.manifestPath ||
        violation.guardId ||
        'n/a';
      return `- [${violation.section}] ${violation.message} (${location})`;
    })
    .join('\n');

/** @param {{profilePath:string,rootDir?:string}} options */
const runBoundaryGuardChecks = ({ profilePath, rootDir = process.cwd() }) => {
  const resolvedProfilePath = path.resolve(profilePath);
  /** @type {unknown} */
  const profile = readJsonFile(resolvedProfilePath);
  validateProfileShape(profile);
  const { importGuards, scanExtensions = DEFAULT_SCAN_EXTENSIONS } = profile;

  const importGuardReport = validateImportGuards({
    importGuards,
    rootDir,
    scanExtensions,
  });
  const allViolations = flattenViolations([
    { section: 'import-guards', violations: importGuardReport.violations },
  ]);
  if (allViolations.length > 0) {
    throw new Error(
      `Boundary anti-pattern checks failed with ${String(
        allViolations.length,
      )} violation(s):\n${formatViolations(allViolations)}`,
    );
  }

  return {
    profilePath: resolvedProfilePath,
    importGuardFilesScanned: importGuardReport.inspectedFiles,
  };
};

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_SCAN_EXTENSIONS,
  extractImportSpecifiers,
  runBoundaryGuardChecks,
  validateImportGuards,
  validateProfileShape,
  walkFiles,
};
