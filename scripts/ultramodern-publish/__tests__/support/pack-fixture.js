const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Every file's path, mode and bytes: all that `npm pack` reads from a fixture.
/** @param {string} directory */
const contentKey = directory => {
  const hash = crypto.createHash('sha256');
  /** @param {string} relative */
  const visit = relative => {
    const absolute = path.join(directory, relative);
    const stat = fs.lstatSync(absolute);
    hash.update(`${JSON.stringify([relative, stat.mode, stat.size])}\n`);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute).sort()) {
        visit(path.join(relative, name));
      }
    } else if (stat.isSymbolicLink()) {
      hash.update(fs.readlinkSync(absolute));
    } else {
      hash.update(fs.readFileSync(absolute));
    }
  };
  visit('');
  return hash.digest('hex');
};

/** @type {Map<string, {bytes: Buffer, filename: string, stdout: string}>} */
const packed = new Map();

/**
 * `execFileSync` for fixture cohorts. The first `npm pack` of each distinct
 * package really runs npm; packing the same bytes again copies that tarball.
 * @param {string} command
 * @param {string[]} args
 * @param {import('node:child_process').ExecFileSyncOptionsWithStringEncoding} options
 */
const packFixture = (command, args, options) => {
  if (command !== 'npm' || args[0] !== 'pack') {
    return execFileSync(command, args, options);
  }
  const [, packageDir, ...flags] = args;
  const destination = flags.pop();
  if (packageDir === undefined || destination === undefined) {
    throw new Error('Missing fixture pack paths');
  }
  const key = JSON.stringify([contentKey(packageDir), flags]);
  let result = packed.get(key);
  if (result === undefined) {
    const stdout = execFileSync(command, args, options);
    const [{ filename }] = JSON.parse(stdout);
    const bytes = fs.readFileSync(path.join(destination, filename));
    result = { bytes, filename, stdout };
    packed.set(key, result);
  } else {
    fs.writeFileSync(path.join(destination, result.filename), result.bytes);
  }
  return result.stdout;
};

module.exports = { packFixture };
