import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveOfficialTsrs } from '../../src/build-config/internal-effect-discovery';

const version = '7.1.0-rc.3';
const commit = 'a'.repeat(40);
const platform = `@effect/tsgo-${process.platform}-${process.arch}`;
function fixture() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'effect-provider-'));
  const write = (file: string, data: unknown) => {
    const name = path.join(dir, 'node_modules', file);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, JSON.stringify(data), { mode: 0o755 });
  };
  write('@effect/tsgo/package.json', {
    name: '@effect/tsgo',
    version: '0.78.0',
  });
  write(`${platform}/package.json`, { name: platform, version: '0.78.0' });
  write(`${platform}/lib/upstream.json`, {
    schemaVersion: 5,
    tags: { tsrs: { latest: version } },
    components: {
      tsrs: {
        [version]: {
          gitHead: commit,
          typescript: { version: '7.1.1-rc', gitHead: commit },
        },
      },
    },
  });
  write(`${platform}/lib/tsc`, 'Go is present but must not be selected');
  return {
    dir,
    write,
    resolve: () => resolveOfficialTsrs(path.join(dir, 'package.json')),
  };
}

test.each([
  'absent client',
  'commit drift',
  'foreign platform',
  'missing binary',
  'missing libraries',
])('rejects %s instead of selecting Effect-Go', fault => {
  const { dir, write, resolve } = fixture();
  try {
    if (fault !== 'absent client')
      write('tsrs/package.json', {
        name: 'tsrs',
        version,
        tsrs: {
          typescriptVersion: '7.1.1-rc',
          typescriptCommit: fault === 'commit drift' ? 'b'.repeat(40) : commit,
        },
      });
    if (fault === 'foreign platform')
      write(`${platform}/package.json`, { name: platform, version: '0.77.0' });
    const artifact = `${platform}/artifacts/tsrs/${version}`;
    if (fault !== 'missing binary')
      write(
        `${artifact}/${process.platform === 'win32' ? 'tsrs.exe' : 'tsrs'}`,
        'tsrs',
      );
    if (fault !== 'missing libraries') write(`${artifact}/lib.d.ts`, 'library');
    assert.throws(
      resolve,
      fault === 'absent client'
        ? /tsrs\/package.json/
        : fault.startsWith('missing')
          ? /ENOENT/
          : /requires matching tsrs/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
