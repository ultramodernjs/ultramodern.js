import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  getBuildConfigEnvironment,
  resolveEffectTsgoCompiler,
  resolveEffectTsrsCompiler,
} from '../../src/build-config/public';

const require = createRequire(import.meta.url);
test('build and API consumers select the same official Rust executable without a Go fallback', () => {
  const from = import.meta.url;
  const binary = resolveEffectTsrsCompiler({ from });
  assert.equal(resolveEffectTsgoCompiler({ from }), binary);
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8' });
  assert.ok(
    version.includes(
      `+effect-tsgo.${require('@effect/tsgo/package.json').version} (tsrs ${require('tsrs/package.json').version},`,
    ),
  );
});

test('reads build config environment without process-global state', () => {
  assert.equal(getBuildConfigEnvironment('PATH'), process.env['PATH']);
  assert.equal(getBuildConfigEnvironment('ULTRAMODERN_MISSING_KEY'), undefined);
  assert.deepEqual(
    Object.getOwnPropertySymbols(process).filter(symbol =>
      symbol.description?.startsWith('@modern-js/app-tools/'),
    ),
    [],
  );
});
