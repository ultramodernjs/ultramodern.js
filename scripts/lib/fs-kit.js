/**
 * Dependency-free filesystem helpers shared by fork-owned scripts.
 */
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '../..');

/** @param {string} filePath */
const readJsonFile = filePath => {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse JSON in ${filePath}: ${message}`);
  }
};

/**
 * @param {string} filePath
 * @param {unknown} value
 * @param {{ atomic?: boolean }} [options]
 * @returns {string}
 */
const writeJsonFile = (filePath, value, options = {}) => {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  if (options.atomic === false) {
    fs.writeFileSync(filePath, json);
    return filePath;
  }

  const temporaryPath = `${filePath}.tmp`;
  fs.writeFileSync(temporaryPath, json);
  fs.renameSync(temporaryPath, filePath);
  return filePath;
};

module.exports = {
  readJsonFile,
  repoRoot,
  writeJsonFile,
};
