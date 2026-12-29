import { basename } from 'node:path';
import { parse } from '@babel/parser';
import traverse, { type NodePath } from '@babel/traverse';
import remapping from '@jridgewell/remapping';
import type { SerializedServerGlobalVars } from '@modern-js/plugin-bff-extensions/server-global-vars';
import { fs } from '@modern-js/utils';
import MagicString from 'magic-string';

const RELEASE_IDENTITY_GLOBAL_NAMES = [
  'ULTRAMODERN_BUILD_MARKER',
  'ULTRAMODERN_SOURCE_REVISION',
  'ULTRAMODERN_RELEASE_VERSION',
] as const;

const JAVASCRIPT_FILE = /\.(?:c|m)?js$/u;

function globalName(
  node: NodePath['node'],
  scope: NodePath['scope'],
): string | undefined {
  if (node.type === 'Identifier' && scope.getBinding(node.name) === undefined) {
    return node.name;
  }
  if (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.property.type === 'Identifier'
  ) {
    const object = globalName(node.object, scope);
    if (object !== undefined) return `${object}.${node.property.name}`;
  }
  return undefined;
}

function isRead(path: NodePath): boolean {
  const { parentPath, key } = path;
  if (parentPath == null || !path.isReferenced()) return false;
  if (
    parentPath.isUpdateExpression() ||
    parentPath.isUnaryExpression({ operator: 'delete' })
  ) {
    return false;
  }
  if (parentPath.isExportSpecifier()) return false;
  if (parentPath.isForInStatement() || parentPath.isForOfStatement()) {
    return key !== 'left';
  }
  return true;
}

async function finalizeFile(
  filename: string,
  globalVars: SerializedServerGlobalVars,
  releaseIdentityBanner: string,
): Promise<void> {
  const source = await fs.readFile(filename, 'utf8');
  const ast = parse(source, {
    sourceType: 'unambiguous',
    sourceFilename: filename,
  });
  const code = new MagicString(source);
  const replace = (path: NodePath, name: string | undefined) => {
    const { start, end } = path.node;
    if (
      name === undefined ||
      !Object.hasOwn(globalVars, name) ||
      start == null ||
      end == null ||
      !isRead(path)
    ) {
      return;
    }
    let prefix = '';
    if (
      path.parentPath?.isObjectProperty({ shorthand: true }) &&
      path.key === 'value'
    ) {
      prefix =
        name === '__proto__'
          ? '["__proto__"]: '
          : `${source.slice(start, end)}: `;
    }
    const preservedComments = path.isMemberExpression()
      ? (ast.comments ?? [])
          .map(comment => {
            const { start: from, end: to } = comment;
            return from != null && to != null && from >= start && to <= end
              ? `${source.slice(from, to)}\n`
              : '';
          })
          .join('')
      : '';
    code.overwrite(
      start,
      end,
      `${prefix}(${preservedComments}${globalVars[name]})`,
    );
    path.skip();
  };
  traverse(ast, {
    ReferencedIdentifier(path) {
      if (!path.isIdentifier()) return;
      replace(path, globalName(path.node, path.scope));
    },
    MemberExpression(path) {
      replace(path, globalName(path.node, path.scope));
    },
  });
  if (releaseIdentityBanner !== '') {
    const hashbangEnd = ast.program.interpreter?.end;
    if (hashbangEnd != null) {
      code.appendLeft(hashbangEnd, `\n${releaseIdentityBanner.trimEnd()}`);
    } else {
      code.prepend(releaseIdentityBanner);
    }
  }
  if (!code.hasChanged()) return;

  const sourceMapFilename = `${filename}.map`;
  if (await fs.pathExists(sourceMapFilename)) {
    const inputMap = await fs.readFile(sourceMapFilename, 'utf8');
    const name = basename(filename);
    const editMap = code.generateMap({ file: name, source: name, hires: true });
    const composedMap = remapping([editMap.toString(), inputMap], () => null);
    await fs.writeFile(sourceMapFilename, composedMap.toString());
  }
  await fs.writeFile(filename, code.toString());
}

/** Finalizes globals in exactly the files the server compiler emitted. */
export const transformServerGlobalVars = async (
  emittedFiles: readonly string[],
  globalVars: SerializedServerGlobalVars,
): Promise<void> => {
  if (Object.keys(globalVars).length === 0) return;

  const releaseIdentityBanner = RELEASE_IDENTITY_GLOBAL_NAMES.every(name =>
    Object.hasOwn(globalVars, name),
  )
    ? // String statements, so a following "use strict" stays in the prologue.
      `${RELEASE_IDENTITY_GLOBAL_NAMES.map(name => `${globalVars[name]};`).join('')}\n`
    : '';

  await Promise.all(
    emittedFiles
      .filter(filename => JAVASCRIPT_FILE.test(filename))
      .map(filename =>
        finalizeFile(filename, globalVars, releaseIdentityBanner),
      ),
  );
};
