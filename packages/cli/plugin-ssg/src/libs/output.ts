import { lstatSync } from 'node:fs';
import type { ServerRoute, SSGFinalization } from '@modern-js/types';
import { fs } from '@modern-js/utils';
import normalize from 'normalize-path';
import path from 'path';
import type { SsgRoute } from '../types';
import { formatOutput } from './util';

// Do not let distinct URLs silently overwrite one another on a
// case-insensitive or Unicode-normalizing build filesystem.
const outputKey = (file: string) => file.normalize('NFC').toLowerCase();

// A URL segment must not turn into a separator or traversal after decoding.
function assertSafePath(value: string) {
  for (const segment of value.split('/')) {
    const decoded = decodeURIComponent(segment);
    if (
      decoded === '.' ||
      decoded === '..' ||
      /[\x00-\x1f/\\:?#*]/u.test(decoded)
    ) {
      throw new Error(`Unsafe SSG path: ${value}`);
    }
  }
}

export function planDocuments(routes: SsgRoute[], originals: ServerRoute[]) {
  const urls = new Set<string>();
  const outputs = new Map<string, SsgRoute>();
  const expected = routes.map(route => {
    const { entryName } = route;
    const urlPath = normalize(route.urlPath) || '/';
    const entryPath = formatOutput(route.output);
    if (
      entryName === undefined ||
      entryName === '' ||
      !urlPath.startsWith('/') ||
      path.isAbsolute(entryPath) ||
      !/\.html?$/iu.test(entryPath)
    ) {
      throw new Error(`Invalid SSG document: ${urlPath} → ${entryPath}`);
    }
    assertSafePath(urlPath);
    assertSafePath(entryPath);
    // At request time there is no entry name to disambiguate a URL.
    if (urls.has(urlPath) || outputs.has(outputKey(entryPath))) {
      throw new Error(`Duplicate SSG document: ${urlPath} → ${entryPath}`);
    }
    urls.add(urlPath);
    outputs.set(outputKey(entryPath), route);
    route.urlPath = urlPath;
    route.output = entryPath;
    return { entryName, urlPath, entryPath };
  });

  for (const route of originals) {
    const document = outputs.get(outputKey(normalize(route.entryPath)));
    if (
      document !== undefined &&
      (document.entryName !== route.entryName ||
        document.urlPath !== normalize(route.urlPath))
    ) {
      throw new Error(
        `SSG output collides with ${route.urlPath}: ${document.output}`,
      );
    }
  }
  return expected;
}

export function writeHtmlFile(
  htmlAry: (string | undefined)[],
  expected: SSGFinalization['expected'],
  baseDir: string,
) {
  if (htmlAry.length !== expected.length) {
    throw new Error('Missing SSG render results');
  }
  // Check the whole batch before writing even the first document. An existing
  // parent must be a real directory, not a symlink out of the build tree.
  const files = new Set(
    expected.map(document => outputKey(document.entryPath)),
  );
  for (const [index, { entryPath, urlPath }] of expected.entries()) {
    const html = htmlAry[index];
    if (html !== undefined && !/\S/u.test(html)) {
      throw new Error(`Empty SSG document: ${urlPath}`);
    }
    let relative = '';
    for (const segment of entryPath.split('/')) {
      relative = path.posix.join(relative, segment);
      const stat = lstatSync(path.join(baseDir, relative), {
        throwIfNoEntry: false,
      });
      const invalid =
        relative === entryPath
          ? stat !== undefined && (!stat.isFile() || stat.nlink > 1)
          : files.has(outputKey(relative)) ||
            (stat !== undefined && !stat.isDirectory());
      if (invalid) throw new Error(`Unsafe SSG output: ${entryPath}`);
    }
  }
  const skipped: SSGFinalization['skipped'] = [];
  for (const [index, { entryName, urlPath, entryPath }] of expected.entries()) {
    const html = htmlAry[index];
    if (html === undefined) {
      skipped.push({ entryName, urlPath });
      continue;
    }
    fs.outputFileSync(path.join(baseDir, entryPath), html);
  }
  return skipped;
}
