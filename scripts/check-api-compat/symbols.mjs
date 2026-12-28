import {
  isReadonlySymbol,
  isTypeOnlyAlias,
  ts,
} from '../prebundle/ultramodern/api-compiler.mjs';

const F = ts.SymbolFlags;
/**
 * @template T
 * @param {Iterable<[string, T]>} entries
 * @returns {Record<string, T>}
 */
export function sorted(entries) {
  return Object.fromEntries(
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}
/**
 * @param {ts.Type} type
 * @returns {import("./diff.mjs").Literal[] | undefined}
 */
function literals(type) {
  /** @type {import("./diff.mjs").Literal[]} */
  const values = [];
  for (const part of type.isUnion() ? type.types : [type]) {
    if ((part.flags & ts.TypeFlags.EnumLiteral) !== 0) return;
    if (part.isStringLiteral() || part.isNumberLiteral())
      values.push(part.value);
    else if ((part.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
      if (
        !('intrinsicName' in part) ||
        (part.intrinsicName !== 'true' && part.intrinsicName !== 'false')
      )
        throw new TypeError('Invalid TypeScript boolean literal');
      values.push(part.intrinsicName === 'true');
    } else return;
  }
  return values.sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'),
  );
}
/**
 * @param {ts.Type} type
 * @param {ts.TypeChecker} checker
 * @param {boolean} properties
 */
function members(type, checker, properties) {
  /** @type {[string, import("./diff.mjs").Member][]} */
  const result = [];
  for (const p of checker.getPropertiesOfType(type)) {
    const decl = p.valueDeclaration ?? p.declarations?.[0];
    const name = decl === undefined ? undefined : ts.getNameOfDeclaration(decl);
    if (
      decl === undefined ||
      p.name.startsWith('__@') ||
      (name !== undefined && ts.isPrivateIdentifier(name))
    )
      continue;
    const mods = ts.getCombinedModifierFlags(decl);
    if ((mods & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0)
      continue;
    /** @type {import("./diff.mjs").Member} */
    const item = {};
    if ((p.flags & F.Optional) !== 0) item.optional = true;
    if (
      isReadonlySymbol(p) ||
      (mods & ts.ModifierFlags.Readonly) !== 0 ||
      ((p.flags & F.GetAccessor) !== 0 && (p.flags & F.SetAccessor) === 0)
    )
      item.readonly = true;
    if (properties) {
      const t = checker.getTypeOfSymbolAtLocation(p, decl);
      if (item.optional === true && t.isUnion()) {
        const parts = t.types.filter(
          x => (x.flags & ts.TypeFlags.Undefined) === 0,
        );
        const groups = parts.map(literals);
        if (groups.every(group => group !== undefined))
          item.literals = groups.flat().sort();
      } else item.literals = literals(t);
    } else item.kind = (p.flags & F.Method) !== 0 ? 'method' : 'property';
    result.push([p.name, item]);
  }
  return sorted(result);
}
/**
 * @param {ts.TypeChecker} checker
 * @param {ts.Type} type
 * @param {Set<ts.Type>} [seen]
 * @returns {boolean}
 */
function completeBases(checker, type, seen = new Set()) {
  if (seen.has(type)) return true;
  seen.add(type);
  for (const decl of type.symbol?.declarations ?? []) {
    if (!ts.isClassLike(decl) && !ts.isInterfaceDeclaration(decl)) continue;
    for (const clause of decl.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const base of clause.types) {
        const parent = checker.getTypeAtLocation(base);
        if (
          (parent.flags & ts.TypeFlags.Any) !== 0 ||
          !completeBases(checker, parent, seen)
        )
          return false;
      }
    }
  }
  return true;
}
// Expand tuple rest parameters so (...args: [string]) and (x: string)
// describe the same call. Generic variadic tuples have no proven minimum.
/**
 * @param {ts.TypeChecker} checker
 * @param {ts.Signature} signature
 */
function signatureShape(checker, signature) {
  const optional = [];
  for (const parameter of signature.parameters) {
    const decl = parameter.valueDeclaration;
    if (decl === undefined) return;
    const type = checker.getTypeOfSymbolAtLocation(parameter, decl);
    const rest = 'dotDotDotToken' in decl && decl.dotDotDotToken !== undefined;
    if (rest && checker.isTupleType(type)) {
      if (
        !('target' in type) ||
        typeof type.target !== 'object' ||
        type.target === null ||
        !('elementFlags' in type.target)
      )
        throw new TypeError('Missing TypeScript tuple flags');
      if (!Array.isArray(type.target.elementFlags))
        throw new TypeError('Invalid TypeScript tuple flags');
      /** @type {unknown[]} */
      const flags = type.target.elementFlags;
      if (!flags.every(f => typeof f === 'number'))
        throw new TypeError('Invalid TypeScript tuple flags');
      if (flags.some(f => (f & ts.ElementFlags.Variadic) !== 0)) return;
      optional.push(...flags.map(f => (f & ts.ElementFlags.Required) === 0));
    } else {
      if (rest && (type.flags & ts.TypeFlags.TypeParameter) !== 0) return;
      const acceptsVoid = (type.isUnion() ? type.types : [type]).some(
        t => (t.flags & ts.TypeFlags.Void) !== 0,
      );
      optional.push(
        Boolean(
          ('questionToken' in decl && decl.questionToken) ||
            ('initializer' in decl && decl.initializer) ||
            rest ||
            acceptsVoid,
        ),
      );
    }
  }
  const min = optional.lastIndexOf(false) + 1;
  return { optional: optional.map((canOmit, i) => canOmit && i >= min), min };
}
// getExportsOfModule returns the original class/function for a star export.
// Its symbol alone cannot distinguish "export *" from "export type *".
/**
 * @param {ts.TypeChecker} checker
 * @param {ts.Symbol} module
 * @param {ts.__String} name
 * @param {Set<ts.Symbol>} [seen]
 * @returns {boolean}
 */
function runtimePath(checker, module, name, seen = new Set()) {
  if (seen.has(module)) return false;
  seen.add(module);
  const direct = module.exports?.get(name);
  if (direct !== undefined) return !isTypeOnlyAlias(checker, direct);
  for (const decl of module.declarations ?? []) {
    if (!ts.isSourceFile(decl)) continue;
    for (const statement of decl.statements) {
      if (
        !ts.isExportDeclaration(statement) ||
        statement.isTypeOnly ||
        statement.exportClause !== undefined ||
        statement.moduleSpecifier === undefined
      )
        continue;
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier);
      if (target !== undefined && runtimePath(checker, target, name, seen))
        return true;
    }
  }
  return false;
}
/**
 * @param {ts.TypeChecker} checker
 * @param {ts.Symbol} module
 * @param {string} directory
 */
export function walk(checker, module, directory) {
  /** @type {[string, import("./diff.mjs").ExportedSymbol][]} */
  const entries = [];
  for (const exported of checker.getExportsOfModule(module)) {
    const alias = (exported.flags & F.Alias) !== 0;
    const symbol = alias ? checker.getAliasedSymbol(exported) : exported;
    const decl = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (decl === undefined) {
      entries.push([exported.name, { unknown: true }]);
      continue;
    }
    const path = decl.getSourceFile().fileName;
    const value =
      (symbol.flags & F.Value) !== 0 &&
      runtimePath(checker, module, exported.escapedName);
    const origin =
      path.includes('/node_modules/') || path.includes('/compiled/')
        ? 'external'
        : path.startsWith(directory + '/')
          ? 'local'
          : 'workspace';
    /** @type {import("./diff.mjs").SymbolInfo} */
    const info = {
      kind: value ? ((symbol.flags & F.Type) !== 0 ? 'both' : 'value') : 'type',
      origin,
    };
    const type = checker.getDeclaredTypeOfSymbol(symbol);
    const runtime = checker.getTypeOfSymbolAtLocation(symbol, decl);
    if ((symbol.flags & F.Class) !== 0 && completeBases(checker, type)) {
      info.instance = members(type, checker, false);
      info.static = members(runtime, checker, false);
      Reflect.deleteProperty(info.static, 'prototype');
    } else if (
      (symbol.flags & (F.Interface | F.TypeAlias | F.Variable)) !== 0 ||
      ts.isExportAssignment(decl)
    ) {
      const shape =
        (symbol.flags & (F.Interface | F.TypeAlias)) !== 0 ? type : runtime;
      if ((symbol.flags & F.TypeAlias) !== 0) info.literals = literals(type);
      // Inspect one level only. A conditional, intersection or mapped type may
      // lose apparent members when a dependency cannot be resolved.
      if (
        (shape.flags & ts.TypeFlags.Object) !== 0 &&
        'objectFlags' in shape &&
        typeof shape.objectFlags === 'number' &&
        (shape.objectFlags & ts.ObjectFlags.Mapped) === 0 &&
        !checker.isArrayType(shape) &&
        !checker.isTupleType(shape) &&
        completeBases(checker, shape)
      ) {
        info.properties = members(shape, checker, true);
        if (checker.getIndexInfosOfType(shape).length > 0) info.indexed = true;
      }
    }
    if ((symbol.flags & (F.NamespaceModule | F.ValueModule | F.Enum)) !== 0) {
      info.members = checker
        .getExportsOfModule(symbol)
        .map(s => s.name)
        .sort();
    }
    const calls = (value ? runtime : type).getCallSignatures();
    if (calls.length > 0) {
      info.callable = true;
      const shapes = calls.map(signature => signatureShape(checker, signature));
      if (shapes.every(s => s !== undefined)) {
        info.min = Math.min(...shapes.map(s => s.min));
        const [first] = shapes;
        if (shapes.length === 1 && first !== undefined)
          info.optional = first.optional;
      }
    }
    entries.push([exported.name, info]);
  }
  return sorted(entries);
}
