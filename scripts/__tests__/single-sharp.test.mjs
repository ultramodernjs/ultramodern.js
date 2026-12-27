import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parsePnpmLockfile as parse } from '../lib/parse-pnpm-lockfile.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// Two sharp copies in one process load two libvips builds that share GLib
// type registrations: image decoding logs GLib-GObject-CRITICAL and fails on
// Windows. The image path (plugin-image, ipx, @rsbuild-image/*)
// must resolve the single sharp its published consumers get.
test('the workspace lockfile resolves exactly one sharp version', () => {
  const lock = parse(
    readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8'),
  );
  const copies = Object.keys(lock.packages).filter(key =>
    key.startsWith('sharp@'),
  );
  assert.equal(copies.length, 1, `sharp resolutions: ${copies.join(', ')}`);
});
