import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const pluginImageRequire = createRequire(
  path.resolve(
    __dirname,
    '../../../../packages/runtime/plugin-image/package.json',
  ),
);
const rsbuildImageEntry = pluginImageRequire.resolve('@rsbuild-image/core');
const imageSizeEntry = createRequire(rsbuildImageEntry).resolve('image-size');
// Each case parses untrusted bytes in a throwaway child so an unbounded parse
// loop surfaces as a deterministic failure instead of hanging the suite. A
// healthy child finishes in ~60ms; the bound only has to be small enough to
// stay well inside the runner's per-test timeout.
const CHILD_TIMEOUT_MS = 5_000;

function hex(value: string): readonly number[] {
  return [...Buffer.from(value.replaceAll(/\s/g, ''), 'hex')];
}

const jxlContainerPrefix = `
  0000000c4a584c200d0a870a
  00000014667479706a786c20000000006a786c20
`;

type ChildResult =
  | { outcome: 'parsed'; result: { height: unknown; width: unknown } }
  | { errorName: string; outcome: 'rejected' };

const malformedInputs = [
  {
    bytes: hex(`
      00000010667479706176696600000000
      000000306d65746100000000
      0000002469707270
      0000001c6970636f
      0000000069737065000000000000000700000009
    `),
    name: 'terminal size-zero HEIF ispe box',
  },
  {
    bytes: hex(`
      00000010667479706176696600000000
      000000306d65746100000000
      0000002469707270
      0000001c6970636f
      0000000069737065000000000000000700000009
      0000000866726565
    `),
    name: 'HEIF ispe box extending beyond ipco',
  },
  {
    bytes: hex('69636e73000000106963303700000000'),
    name: 'zero-length ICNS entry',
  },
  {
    bytes: hex(`${jxlContainerPrefix} 000000086a786c70`),
    name: 'undersized JXL partial-stream box',
  },
  {
    bytes: hex(`
      0000000c6a5020200d0a870a
      00000014667479706a703220000000006a703220
      000000046a703268
      00000010696864720000000900000007
    `),
    name: 'undersized JP2 header box',
  },
  {
    bytes: hex(`
      0000000c6a5020200d0a870a
      00000014667479706a703220000000006a703220
      000000186a703268
      00000004696864720000000900000007
    `),
    name: 'undersized JP2 image-header box',
  },
  {
    bytes: hex('ffd8ffe00000'),
    name: 'zero-length JPEG segment',
  },
  {
    bytes: hex('ffd8ffe00001'),
    name: 'one-byte JPEG segment',
  },
] as const;

function parseBufferInChild(bytes: readonly number[]): ChildResult {
  const source = `
    const { imageSize } = require(${JSON.stringify(imageSizeEntry)});
    let output;
    try {
      const { height, width } = imageSize(Uint8Array.from(${JSON.stringify(bytes)}));
      output = { outcome: 'parsed', result: { height, width } };
    } catch (error) {
      output = {
        outcome: 'rejected',
        errorName: error instanceof Error ? error.name : typeof error,
      };
    }
    process.stdout.write(JSON.stringify(output));
  `;
  const execution = spawnSync(process.execPath, ['--eval', source], {
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  });

  expect(execution.error).toBeUndefined();
  expect(execution.signal).toBeNull();
  expect(execution.status).toBe(0);
  expect(execution.stderr).toBe('');

  return JSON.parse(execution.stdout) as ChildResult;
}

function expectBoundedDimension(value: unknown): void {
  expect(Number.isSafeInteger(value)).toBe(true);
  expect(value as number).toBeGreaterThanOrEqual(0);
}

describe('image-size resolved by @rsbuild-image/core', () => {
  it.each(malformedInputs)('terminates on $name', ({ bytes }) => {
    const actual = parseBufferInChild(bytes);

    if (actual.outcome === 'rejected') {
      expect(actual.errorName).toMatch(/Error$/);
    } else {
      expectBoundedDimension(actual.result.width);
      expectBoundedDimension(actual.result.height);
    }
  });
});
