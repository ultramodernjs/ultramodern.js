import fs from 'node:fs';
import path from 'node:path';
import { findMatchedSourcePath, findSourceEntry } from '@modern-js/utils';
import { createMatchPath as oCreateMatchPath } from '@modern-js/utils/tsconfig-paths';
import { fileURLToPath, pathToFileURL } from 'url';

/** @import { ResolveHookContext } from 'node:module' */

/** @type {Record<string, string[]>} */
const sourceExtensions = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

/** @type {ReturnType<typeof oCreateMatchPath> | undefined} */
let matchPath;
/** @type {string | undefined} */
let appDir;

// Node's ESM loader does not guarantee that `context.parentURL` is always a
// `file://` URL. Some packages, such as Tailwind v4, can trigger resolutions
// from synthetic modules like `data:` URLs. Guarding the conversion here keeps
// app-local relative import handling working for normal file parents without
// crashing on non-file schemes.
/** @param {string | undefined} parentURL */
const getParentPath = parentURL => {
  if (parentURL === undefined || parentURL === '') {
    return process.cwd();
  }

  if (path.isAbsolute(parentURL)) {
    return path.dirname(parentURL);
  }

  try {
    const url = new URL(parentURL);

    if (url.protocol === 'file:') {
      return path.dirname(fileURLToPath(url));
    }
  } catch {}

  return process.cwd();
};

// Node places the request's native condition before any user-added conditions.
/**
 * @template T
 * @param {string} resolvedPath
 * @param {Partial<ResolveHookContext>} context
 * @param {(value: string, context: Partial<ResolveHookContext>, next?: (value: string, context: Partial<ResolveHookContext>) => T) => T} defaultResolve
 */
const resolveSourcePath = (resolvedPath, context, defaultResolve) =>
  defaultResolve(
    context.conditions?.find(
      condition => condition === 'require' || condition === 'import',
    ) === 'require'
      ? resolvedPath
      : pathToFileURL(resolvedPath).href,
    context,
    defaultResolve,
  );

/** @param {{appDir: string, baseUrl?: string | undefined, paths?: Record<string, string[]> | undefined}} options */
export async function initialize({ appDir: currentAppDir, baseUrl, paths }) {
  appDir = fs.existsSync(currentAppDir)
    ? fs.realpathSync(currentAppDir)
    : path.resolve(currentAppDir);
  matchPath = oCreateMatchPath(baseUrl || './', paths || {});
}

/**
 * @template T
 * @param {string} specifier
 * @param {Partial<ResolveHookContext>} context
 * @param {(value: string, context: Partial<ResolveHookContext>, next?: (value: string, context: Partial<ResolveHookContext>) => T) => T} defaultResolve
 */
export function resolve(specifier, context, defaultResolve) {
  // Without this branch, app-local imports like `../service/user` would fail
  // under native ESM because Node does not try `.ts` / `.js` extensions here.
  const parentPath = getParentPath(context.parentURL);
  const relativeFromApp =
    appDir === undefined ? '' : path.relative(appDir, parentPath);

  const isAppFile =
    appDir !== undefined &&
    appDir !== '' &&
    (parentPath === appDir ||
      (relativeFromApp !== '' &&
        !relativeFromApp.startsWith('..') &&
        !path.isAbsolute(relativeFromApp)));

  // NodeNext sources name the emitted JS file. Prefer a real JS file and
  // leave URL escapes, queries and fragments to the native resolver.
  if (
    isAppFile &&
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !relativeFromApp.split(path.sep).includes('node_modules') &&
    !/[?#%]/.test(specifier)
  ) {
    const ext = path.extname(specifier);
    const candidates = sourceExtensions[ext];
    if (
      candidates !== undefined &&
      !fs.existsSync(path.resolve(parentPath, specifier))
    ) {
      for (const extension of candidates) {
        const file = path.resolve(
          parentPath,
          specifier.slice(0, -ext.length) + extension,
        );
        if (fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true) {
          return resolveSourcePath(file, context, defaultResolve);
        }
      }
    }
  }

  if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !Boolean(path.extname(specifier)) &&
    isAppFile
  ) {
    const matchedPath = path.resolve(parentPath, specifier);
    const resolvedPath = findSourceEntry(matchedPath) || matchedPath;

    if (resolvedPath !== '' && fs.existsSync(resolvedPath)) {
      return resolveSourcePath(resolvedPath, context, defaultResolve);
    }
  }

  if (matchPath === undefined || !isAppFile) {
    return defaultResolve(specifier, context, defaultResolve);
  }

  // Without this rewrite, aliases such as `@service/user` and
  // `@service/user.js` would be left to Node's default resolver, which cannot
  // map tsconfig paths to the real source files.
  const match = findMatchedSourcePath(matchPath, specifier);
  if (match === undefined || match === '') {
    return defaultResolve(specifier, context, defaultResolve);
  }

  const resolvedPath = findSourceEntry(match) || match;
  return resolveSourcePath(resolvedPath, context, defaultResolve);
}
