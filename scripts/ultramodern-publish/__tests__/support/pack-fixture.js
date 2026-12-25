const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Every file's path, mode and bytes: all that `npm pack` reads from a fixture.
const contentKey = directory => {
  const hash = crypto.createHash('sha256');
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

const packed = new Map();

/**
 * `execFileSync` for fixture cohorts. The first `npm pack` of each distinct
 * package really runs npm; packing the same bytes again copies that tarball.
 */
const packFixture = (command, args, options) => {
  if (command !== 'npm' || args[0] !== 'pack') {
    return execFileSync(command, args, options);
  }
  const [, packageDir, ...flags] = args;
  const destination = flags.pop();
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
