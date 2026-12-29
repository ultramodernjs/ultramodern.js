const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createProcessEnv,
  runCommand,
  runCommandList,
} = require('../process-kit');

/** @param {string} script */
const nodeArgs = script => ['-e', script];

const streams = /** @type {const} */ (['stdout', 'stderr']);
for (const stream of streams) {
  test(`runCommand captures >1 MiB of ${stream} with an explicit maxBuffer`, () => {
    const output = 'x'.repeat(1024 * 1024 + 64 * 1024);
    const result = runCommand(
      process.execPath,
      nodeArgs(`process.${stream}.write('x'.repeat(${output.length}))`),
      { stdio: 'pipe', maxBuffer: 2 * 1024 * 1024 },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.processStatus, 0);
    assert.equal(result.exitCode, 0);
    assert.equal(result[stream], output);
    assert.equal(result[stream === 'stdout' ? 'stderr' : 'stdout'], '');
  });

  /** @type {[string, { maxBuffer?: number }, number][]} */
  const limits = [
    ['default', {}, 1024 * 1024 + 64 * 1024],
    ['explicit smaller', { maxBuffer: 64 * 1024 }, 128 * 1024],
  ];
  for (const [label, options, outputBytes] of limits) {
    test(`runCommand enforces the ${label} ${stream} buffer limit`, () => {
      const result = runCommand(
        process.execPath,
        nodeArgs(`process.${stream}.write('x'.repeat(${outputBytes}))`),
        { stdio: 'pipe', ...options },
      );

      assert.ok(result.error !== undefined && 'code' in result.error);
      assert.equal(result.error.code, 'ENOBUFS');
      assert.equal(result.exitCode, 1);
    });
  }
}

test('runCommand passes shell metacharacters as literal args', () => {
  const result = runCommand(
    process.execPath,
    [
      '-e',
      'process.stdout.write(process.argv[1])',
      'literal && not shell',
    ],
    { stdio: 'pipe' },
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'literal && not shell');
});

test('child environments scrub inherited names and apply the last case variant', () => {
  const name = 'Process_Kit_Inherited';
  const original = process.env[name];
  try {
    process.env[name] = 'stale';
    const env = createProcessEnv({
      PROCESS_KIT_INHERITED: undefined,
      PROCESS_KIT_OVERRIDE: 'stale',
      Process_Kit_Override: 'current',
    });
    env['PROCESS_KIT_REMOVED'] = undefined;
    env['PROCESS_KIT_LATE'] = 'stale';
    env['Process_Kit_Late'] = 'updated';
    const result = runCommand(
      process.execPath,
      nodeArgs(`process.stdout.write(JSON.stringify(Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^process_kit_(inherited|override|late|removed)$/i.test(key)),
      )))`),
      { env, stdio: 'pipe' },
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      Process_Kit_Override: 'current',
      Process_Kit_Late: 'updated',
    });
  } finally {
    if (original === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = original;
    }
  }
});

test('runCommandList stops on first failure by default', () => {
  const results = runCommandList(
    [
      { id: 'first', command: process.execPath, args: nodeArgs('process.exit(2)') },
      { id: 'second', command: process.execPath, args: nodeArgs('process.exit(0)') },
    ],
    { stdio: 'pipe' },
  );

  assert.equal(results.length, 1);
  assert.ok(results[0]);
  assert.equal(results[0].id, 'first');
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].exitCode, 2);
});
