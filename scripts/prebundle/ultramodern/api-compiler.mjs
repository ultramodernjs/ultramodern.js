// Only the classic checker exposes the AST used by API snapshots. Resolve it
// from its workspace owner, never from the project being inspected or PATH.
import ts from '@typescript/typescript6';

export { ts };

// These checker internals have no public TS6 declarations. Reject an
// incompatible compiler rather than reporting a writable or runtime export.
/** @param {ts.Symbol} symbol */
export function isReadonlySymbol(symbol) {
  if (
    !('getCheckFlags' in ts) ||
    typeof ts.getCheckFlags !== 'function' ||
    !('CheckFlags' in ts) ||
    typeof ts.CheckFlags !== 'object' ||
    ts.CheckFlags === null ||
    !('Readonly' in ts.CheckFlags) ||
    typeof ts.CheckFlags.Readonly !== 'number'
  )
    throw new TypeError('API snapshots require TypeScript symbol check flags');
  /** @type {unknown} */
  const flags = ts.getCheckFlags(symbol);
  if (typeof flags !== 'number')
    throw new TypeError('Invalid TypeScript symbol check flags');
  return (flags & ts.CheckFlags.Readonly) !== 0;
}

/**
 * @param {ts.TypeChecker} checker
 * @param {ts.Symbol} symbol
 */
export function isTypeOnlyAlias(checker, symbol) {
  if (
    !('getTypeOnlyAliasDeclaration' in checker) ||
    typeof checker.getTypeOnlyAliasDeclaration !== 'function'
  )
    throw new TypeError(
      'API snapshots require TypeScript type-only alias resolution',
    );
  return checker.getTypeOnlyAliasDeclaration(symbol) !== undefined;
}
