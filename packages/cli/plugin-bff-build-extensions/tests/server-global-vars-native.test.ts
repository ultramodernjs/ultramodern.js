import assert from 'node:assert/strict';
import * as NodeChildProcessSpawner from '@effect/platform-node-shared/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { test } from '@rstest/core';
import { Config, Effect, Layer, Option, Schema, Stream } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const services = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);

const runNativeCase = (script: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ownedTempDir = yield* Config.option(Config.String('OWNED_TEMP_DIR'));
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: Option.getOrUndefined(ownedTempDir),
      prefix: 'server-global-vars-',
    });
    const sourceUrl = yield* path.toFileUrl(
      path.resolve(__dirname, '../src/server-global-vars.ts'),
    );
    const serializerUrl = yield* path.toFileUrl(
      path.resolve(
        __dirname,
        '../../plugin-bff-extensions/src/server-global-vars/index.ts',
      ),
    );
    const prelude = `
import assert from 'node:assert/strict';
import { createRequire, SourceMap } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const nativeLoads = [];
const nativeLoadAttempts = [];
const originalDlopen = process.dlopen;
process.dlopen = function (...args) {
  nativeLoadAttempts.push(args[1]);
  const result = Reflect.apply(originalDlopen, this, args);
  nativeLoads.push(args[1]);
  return result;
};
const { serializeServerGlobalVars } = await import(${yield* encodeJson(serializerUrl.href)});
const { transformServerGlobalVars } = await import(${yield* encodeJson(sourceUrl.href)});
const swcLoads = (loads = nativeLoads) => loads.filter(filename =>
  path.basename(filename).startsWith('swc.') && filename.endsWith('.node'),
);
assert.deepEqual(swcLoads(nativeLoadAttempts), [], 'source import must not attempt native SWC loading');
`;

    const child = yield* ChildProcess.make(
      process.execPath,
      ['--input-type=module', '--eval', `${prelude}\n${script}`],
      {
        extendEnv: true,
        env: {
          BFF_GLOBAL_VARS_TEST_DIRECTORY: directory,
          NODE_OPTIONS: '',
          SWC_BINARY_PATH: '',
        },
        stdin: 'ignore',
        killSignal: 'SIGKILL',
      },
    );
    const [stdout, stderr, status] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: 3 },
    ).pipe(Effect.timeout(30_000));
    assert.equal(status, 0, `${stdout}\n${stderr}`);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);

test(
  'cold source import and non-transform APIs leave native SWC unloaded',
  () =>
    runNativeCase(`
const directory = process.env.BFF_GLOBAL_VARS_TEST_DIRECTORY;
const globals = serializeServerGlobalVars((_config, context) => ({ context }));
assert.deepEqual(globals, { context: '{"env":"server","target":"node"}' });
const emitted = path.join(directory, 'emitted.js');
await writeFile(emitted, 'module.exports = GLOBAL_VALUE;');
const emptyGlobals = transformServerGlobalVars([emitted], {});
assert.ok(emptyGlobals instanceof Promise);
assert.equal(await emptyGlobals, undefined);
assert.equal(await transformServerGlobalVars([], globals), undefined);
assert.equal(await transformServerGlobalVars([path.join(directory, 'emitted.d.ts')], globals), undefined);
// A reported emitted file that does not exist is an inconsistent compile result.
await assert.rejects(transformServerGlobalVars([path.join(directory, 'missing.js')], globals));
assert.deepEqual(swcLoads(nativeLoadAttempts), [], 'serialization and empty outputs must stay cold');
`),
  35_000,
);

test(
  'the owning transform replaces free references without loading native SWC',
  () =>
    runNativeCase(`
const directory = process.env.BFF_GLOBAL_VARS_TEST_DIRECTORY;
const nested = path.join(directory, 'nested');
await mkdir(nested);
const filename = path.join(directory, 'entry.cjs');
const source = [
  '// ULTRAMODERN_BUILD_MARKER remains a comment.',
  "const literal = 'ULTRAMODERN_BUILD_MARKER';",
  'module.exports = {',
  '  marker: ULTRAMODERN_BUILD_MARKER,',
  '  revision: ULTRAMODERN_SOURCE_REVISION,',
  '  release: ULTRAMODERN_RELEASE_VERSION,',
  '  settings: BUILD_SETTINGS,',
  '  shorthand: { BUILD_SETTINGS },',
  '  shadowed: ((BUILD_SETTINGS) => BUILD_SETTINGS)(42),',
  '  property: ({ BUILD_SETTINGS: 17 }).BUILD_SETTINGS,',
  '  protoProperty: { __proto__ },',
  '  dotted: BUILD_ENV /* retained */ .nested.value,',
  '  shadowedDotted: ((BUILD_ENV) => BUILD_ENV.nested.value)({ nested: { value: 3 } }),',
  '  literal,',
  '  nearMatch: typeof ULTRAMODERN_BUILD_MARKER_NEAR_MATCH,',
  '};',
  '',
].join('\\n');
await writeFile(filename, source);
const originalSourceMap = JSON.stringify({
  version: 3,
  file: 'entry.cjs',
  sources: ['original-entry.cjs'],
  sourcesContent: [source],
  names: [],
  mappings: source.split('\\n').map((_, index) => index === 0 ? 'AAAA' : 'AACA').join(';'),
});
await writeFile(filename + '.map', originalSourceMap);
const esmFilename = path.join(nested, 'entry.mjs');
await writeFile(esmFilename, 'export const marker = ULTRAMODERN_BUILD_MARKER;\\n');
const strictFilename = path.join(nested, 'strict.cjs');
await writeFile(strictFilename, "#!/usr/bin/env node\\n'use strict';\\nmodule.exports = function () { return this; };\\n");
const untouchedFilename = path.join(nested, 'readme.txt');
await writeFile(untouchedFilename, 'ULTRAMODERN_BUILD_MARKER');
const expected = {
  marker: 'catalog-build-2026.12.03+"exact"',
  revision: 'release/erp-10@4f2a9c7',
  release: '1.2.3-release.4',
  settings: { nullable: null, enabled: true, labels: ['tractor', 'český'] },
  shorthand: { BUILD_SETTINGS: { nullable: null, enabled: true, labels: ['tractor', 'český'] } },
  shadowed: 42,
  property: 17,
  protoProperty: { ['__proto__']: { own: true } },
  dotted: 2,
  shadowedDotted: 3,
  literal: 'ULTRAMODERN_BUILD_MARKER',
  nearMatch: 'undefined',
};
const globals = serializeServerGlobalVars({
  ULTRAMODERN_BUILD_MARKER: expected.marker,
  ULTRAMODERN_SOURCE_REVISION: expected.revision,
  ULTRAMODERN_RELEASE_VERSION: expected.release,
  BUILD_SETTINGS: expected.settings,
  'BUILD_ENV.nested': 1,
  'BUILD_ENV.nested.value': expected.dotted,
});
Object.defineProperty(globals, '__proto__', { value: '{"own":true}', enumerable: true });
assert.deepEqual(swcLoads(), []);
// Exactly the emitted inventory: files beside it are not walked into.
const unreported = path.join(nested, 'unreported.js');
await writeFile(unreported, 'module.exports = ULTRAMODERN_BUILD_MARKER;\\n');
const transformed = transformServerGlobalVars(
  [filename, esmFilename, strictFilename, untouchedFilename],
  globals,
);
assert.ok(transformed instanceof Promise);
assert.equal(await transformed, undefined);
assert.deepEqual(swcLoads(nativeLoadAttempts), [], 'replacing globals must not attempt native SWC loading');
const require = createRequire(import.meta.url);
assert.deepEqual(require(filename), expected);
assert.equal((await import(pathToFileURL(esmFilename).href)).marker, expected.marker);
assert.equal(require(strictFilename)(), undefined, 'the release banner must keep "use strict" in the prologue');
const code = await readFile(filename, 'utf8');
assert.ok(code.includes('// ULTRAMODERN_BUILD_MARKER remains a comment.'));
assert.ok(code.includes('ULTRAMODERN_BUILD_MARKER_NEAR_MATCH'));
assert.ok(code.includes('/* retained */'));
assert.ok((await readFile(strictFilename, 'utf8')).startsWith('#!/usr/bin/env node\\n'));
assert.equal(await readFile(untouchedFilename, 'utf8'), 'ULTRAMODERN_BUILD_MARKER');
assert.equal(await readFile(unreported, 'utf8'), 'module.exports = ULTRAMODERN_BUILD_MARKER;\\n');
const transformedSourceMap = await readFile(filename + '.map', 'utf8');
assert.notEqual(transformedSourceMap, originalSourceMap);
const sourceMap = JSON.parse(transformedSourceMap);
assert.equal(sourceMap.version, 3);
assert.ok(sourceMap.sources.some(source => source.endsWith('original-entry.cjs')));
assert.ok(sourceMap.mappings.length > 0);
assert.deepEqual(sourceMap.sourcesContent, [source]);
const generatedLine = code.split('\\n').findIndex(line => line.includes('nearMatch:'));
const { originalLine } = new SourceMap(sourceMap).findEntry(generatedLine, 2);
assert.equal(originalLine, source.split('\\n').findIndex(line => line.includes('nearMatch:')));
`),
  35_000,
);

test(
  'invalid JavaScript rejects the original asynchronous API',
  () =>
    runNativeCase(`
const filename = path.join(process.env.BFF_GLOBAL_VARS_TEST_DIRECTORY, 'invalid.js');
const source = 'const = GLOBAL_VALUE;';
await writeFile(filename, source);
const transformed = transformServerGlobalVars(
  [filename],
  serializeServerGlobalVars({ GLOBAL_VALUE: 'value' }),
);
assert.ok(transformed instanceof Promise);
await assert.rejects(transformed);
assert.deepEqual(swcLoads(nativeLoadAttempts), []);
assert.equal(await readFile(filename, 'utf8'), source);
`),
  35_000,
);
