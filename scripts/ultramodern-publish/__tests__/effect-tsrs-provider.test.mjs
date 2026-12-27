import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { resolveOfficialTsrs } from '../../../packages/solutions/app-tools-extensions/src/build-config/internal-effect-discovery.ts';
import {
  EFFECT_TSGO_VERSION,
  TSRS_VERSION,
} from '../../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';

const require = createRequire(import.meta.url);
test('official Effect tsrs matches the generator, installed client and executable stamp', () => {
  const compiler = resolveOfficialTsrs(import.meta.url);
  const platform = createRequire(
    require.resolve('@effect/tsgo/package.json'),
  ).resolve(`@effect/tsgo-${process.platform}-${process.arch}/package.json`);
  const root = path.dirname(platform);
  const upstream = JSON.parse(
    fs.readFileSync(path.join(root, 'lib/upstream.json'), 'utf8'),
  );
  assert.equal(compiler.tsrsVersion, TSRS_VERSION);
  assert.equal(compiler.effectVersion, EFFECT_TSGO_VERSION);
  assert.equal(compiler.tsrsVersion, upstream.tags.tsrs.latest);
  assert.equal(
    path.dirname(compiler.executable),
    fs.realpathSync(path.join(root, 'artifacts', 'tsrs', TSRS_VERSION)),
  );
  assert.equal(
    execFileSync(compiler.executable, ['--version'], {
      encoding: 'utf8',
    }).trim(),
    `Version ${compiler.typescriptVersion}+effect-tsgo.${EFFECT_TSGO_VERSION} (tsrs ${TSRS_VERSION}, microsoft/TypeScript@${compiler.typescriptCommit.slice(0, 12)})`,
  );
});

for (const key of ['EFFECT_TSGO_BIN', 'TSRS_BINARY']) {
  test(`${key} cannot substitute another compiler`, () => {
    const before = process.env[key];
    try {
      process.env[key] = process.execPath;
      assert.throws(
        () => resolveOfficialTsrs(import.meta.url),
        /must select the official Effect tsrs executable/,
      );
    } finally {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    }
  });
}
