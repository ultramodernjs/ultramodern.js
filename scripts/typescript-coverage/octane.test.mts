import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertProjection, checkOctane } from './octane.mts';

test('an existing TS2322 or a probe in another file cannot prove coverage', () => {
  const files = ['a/foo.tsrx', 'b/foo.tsrx'];
  const diagnostics = files.map(fileName => ({
    fileName,
    line: 2,
    code: 2322,
    category: 'error' as const,
    origin: 'typescript' as const,
    pos: 0,
    end: 1,
    text: 'wrong type',
  }));
  const probes = new Map([
    ['a/foo.tsrx', 2],
    ['b/foo.tsrx', 3],
  ]);
  assert.throws(
    () => assertProjection({ files, diagnostics }, probes),
    /b\/foo.tsrx:3/u,
  );
});

test('Octane checks the admission fixture without leaking probe errors', async () => {
  const diagnostics = await checkOctane([
    'tests/ultramodern-renderers/octane-admission/src/Counter.tsrx',
  ]);
  assert.deepEqual(
    diagnostics.filter(d => d.severity === 'error'),
    [],
  );
});
