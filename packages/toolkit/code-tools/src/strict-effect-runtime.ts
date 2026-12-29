import fs from 'node:fs';
import path from 'node:path';
import type { Binding, NodePath, Scope } from '@babel/traverse';
import * as t from '@babel/types';
import {
  parseSource,
  SourceSyntaxError,
  traverseSource,
  unwrapExpression,
} from './source-analysis.ts';

const edge = '@modern-js/bff-effect/effect-edge';
const nodeRuntime = '@modern-js/bff-effect/effect';
const assembly = '@modern-js/bff-effect/assembly';
const failure =
  'Generated API entries must export defineEffectBff(...) or the native Effect BFF assembly helper with an explicitly composed handler Layer and an unshadowed executable root; entries must implement handlers through HttpApiBuilder.group.';
const MAX_API_SOURCE_MODULES = 256;
const httpRouteMethods = new Set([
  '*',
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'TRACE',
  'CONNECT',
  'QUERY',
]);

/** A bounded, owner-local source resolver; never executes application modules. */
export interface EffectApiSource {
  readonly id: string;
  readonly source: string;
  readonly resolveImport?: (specifier: string) => EffectApiSource | undefined;
}
export type EffectApiImportResolver = (
  specifier: string,
) => EffectApiSource | undefined;

export function createEffectApiImportResolver(
  filename: string,
): EffectApiImportResolver {
  const directory = fs.realpathSync(path.dirname(filename));
  const owner = fs.realpathSync(path.resolve(directory, '..'));
  const resolve =
    (from: string): EffectApiImportResolver =>
    specifier => {
      if (!specifier.startsWith('.')) return undefined;
      const target = path.resolve(path.dirname(from), specifier);
      if (!target.startsWith(`${owner}${path.sep}`)) return undefined;
      for (const candidate of [target, `${target}.ts`, `${target}.mts`]) {
        try {
          const real = fs.realpathSync(candidate);
          if (
            !real.startsWith(`${owner}${path.sep}`) ||
            fs.statSync(real).size > 1_000_000
          )
            return undefined;
          return {
            id: real,
            source: fs.readFileSync(real, 'utf8'),
            resolveImport: resolve(real),
          };
        } catch {
          /* Missing imports fail closed when their implementation is needed. */
        }
      }
      return undefined;
    };
  return resolve(path.join(directory, path.basename(filename)));
}

type ApiModule = EffectApiSource & { file: t.File };

/**
 * Identifiers whose value `node` may evaluate to or contain: TS-wrapped,
 * member, conditional, logical, sequence, assignment and literal-container
 * positions all reach their operands, so writes through them fail closed.
 */
const valueRoots = (node: t.Node | null | undefined): t.Identifier[] => {
  if (node == null) return [];
  node = unwrapExpression(node, true);
  if (t.isIdentifier(node)) return [node];
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node))
    return valueRoots(node.object);
  if (t.isConditionalExpression(node))
    return [...valueRoots(node.consequent), ...valueRoots(node.alternate)];
  if (t.isLogicalExpression(node))
    return [...valueRoots(node.left), ...valueRoots(node.right)];
  if (t.isSequenceExpression(node)) return valueRoots(node.expressions.at(-1));
  if (t.isAssignmentExpression(node)) return valueRoots(node.right);
  if (t.isObjectExpression(node))
    return node.properties.flatMap(property =>
      t.isObjectProperty(property)
        ? valueRoots(property.value)
        : t.isSpreadElement(property)
          ? valueRoots(property.argument)
          : [],
    );
  if (t.isArrayExpression(node))
    return node.elements.flatMap(element =>
      t.isSpreadElement(element)
        ? valueRoots(element.argument)
        : valueRoots(element),
    );
  return [];
};

/**
 * Receivers a write to `target` mutates: the value roots of every member
 * target, including member targets nested in destructuring patterns. A bare
 * identifier target rebinds it, which Babel already reports as non-constant.
 */
const writtenReceivers = (
  target: t.Node | null | undefined,
): t.Identifier[] => {
  if (target == null) return [];
  target = unwrapExpression(target, true);
  if (t.isMemberExpression(target) || t.isOptionalMemberExpression(target))
    return valueRoots(target.object);
  if (t.isObjectPattern(target))
    return target.properties.flatMap(property =>
      writtenReceivers(
        t.isRestElement(property) ? property.argument : property.value,
      ),
    );
  if (t.isArrayPattern(target))
    return target.elements.flatMap(writtenReceivers);
  if (t.isRestElement(target)) return writtenReceivers(target.argument);
  if (t.isAssignmentPattern(target)) return writtenReceivers(target.left);
  return [];
};

/** Proves binding identity and an exported composition, not the occurrence of names. */
export function strictEffectRuntimeTopologyViolation(
  source: string,
  resolveImport?: EffectApiImportResolver,
): string | undefined {
  // The native TypeScript sync API spawns a compiler per module. Spawning from
  // Oxlint's worker can fail with ENOMEM even for one valid API. Parse and bind
  // in-process instead; no application imports, compiler subprocesses or eval.
  const modules = new Map<string, ApiModule>();
  const owners = new Map<t.Node, ApiModule>();
  const paths = new Map<t.Node, NodePath>();
  const mutated = new Set<Binding>();
  /**
   * Mark each receiver's binding mutated, and every binding whose value an
   * alias may hold: its initializer and each value later assigned to it.
   */
  const markMutated = (receivers: readonly t.Identifier[], scope: Scope) => {
    const pending = receivers.map(receiver => ({ receiver, scope }));
    for (let next = pending.pop(); next; next = pending.pop()) {
      const binding = next.scope.getBinding(next.receiver.name);
      if (binding == null || mutated.has(binding)) continue;
      mutated.add(binding);
      const declarator = binding.path.node;
      if (t.isVariableDeclarator(declarator))
        for (const receiver of valueRoots(declarator.init))
          pending.push({ receiver, scope: binding.path.scope });
      for (const violation of binding.constantViolations) {
        const value = violation.isAssignmentExpression()
          ? violation.node.right
          : violation.isForXStatement()
            ? violation.node.right
            : undefined;
        for (const receiver of valueRoots(value))
          pending.push({ receiver, scope: violation.scope });
      }
    }
  };
  const load = (input: EffectApiSource): ApiModule => {
    const existing = modules.get(input.id);
    if (existing != null) return existing;
    if (
      modules.size >= MAX_API_SOURCE_MODULES ||
      input.source.length > 1_000_000
    )
      throw new SourceSyntaxError('API source budget exceeded');
    const file = parseSource(input.source, input.id, 'Invalid API syntax');
    const module = { ...input, file };
    modules.set(input.id, module);
    traverseSource(file, {
      enter(nodePath: NodePath) {
        paths.set(nodePath.node, nodePath);
        owners.set(nodePath.node, module);
        // Babel bindings track rebinding (including destructuring). Also reject
        // member writes through a trusted namespace or any alias of it, and TS
        // value namespace merges.
        const target = nodePath.isAssignmentExpression()
          ? nodePath.node.left
          : nodePath.isUpdateExpression() ||
              nodePath.isUnaryExpression({ operator: 'delete' })
            ? nodePath.node.argument
            : nodePath.isForXStatement()
              ? nodePath.node.left
              : undefined;
        markMutated(writtenReceivers(target), nodePath.scope);
        if (
          nodePath.isTSModuleDeclaration() &&
          t.isIdentifier(nodePath.node.id)
        ) {
          const binding = nodePath.scope.getBinding(nodePath.node.id.name);
          if (binding != null) mutated.add(binding);
        }
      },
    });
    return module;
  };
  try {
    const entry = load({
      id: '/entry.ts',
      source,
      ...(resolveImport === undefined ? {} : { resolveImport }),
    });
    const unwrap = (node: t.Node) => unwrapExpression(node, true);
    const binding = (node: t.Node): Binding | undefined => {
      node = unwrap(node);
      if (!t.isIdentifier(node)) return undefined;
      const nodePath = paths.get(node);
      if (nodePath == null) throw new Error('Missing API lexical scope');
      const value = nodePath.scope.getBinding(node.name);
      // Imported values are live; their lexical bindings must not be reassigned.
      return value != null &&
        value.constantViolations.length === 0 &&
        !mutated.has(value)
        ? value
        : undefined;
    };
    const declaration = (node: t.Node): t.Node | undefined =>
      binding(node)?.path.node;
    const imported = (node: t.Node) => {
      const value = binding(node);
      if (value === undefined) return undefined;
      const decl = value.path.node;
      if (
        (!t.isImportSpecifier(decl) && !t.isImportNamespaceSpecifier(decl)) ||
        (t.isImportSpecifier(decl) && decl.importKind === 'type')
      )
        return undefined;
      const statement = value.path.parent;
      if (!t.isImportDeclaration(statement) || statement.importKind === 'type')
        return undefined;
      return {
        namespace: t.isImportNamespaceSpecifier(decl),
        name: t.isImportNamespaceSpecifier(decl)
          ? '*'
          : t.isIdentifier(decl.imported)
            ? decl.imported.name
            : decl.imported.value,
        specifier: statement.source.value,
      };
    };
    const namespaceSources: Record<string, readonly string[]> = {
      HttpApi: [edge, 'effect/http-api'],
      HttpApiBuilder: [edge, 'effect/http-api'],
      HttpRouter: [edge, 'effect/http'],
    };
    const native = (
      node: t.Node,
      name: string,
      sources?: readonly string[],
    ): boolean => {
      const value = imported(node);
      if (value == null) return false;
      const importedNameMatches = value.namespace
        ? value.specifier === `effect/${name}`
        : value.name === name && value.specifier !== `effect/${name}`;
      return (
        importedNameMatches &&
        (sources ?? namespaceSources[name] ?? [edge]).includes(value.specifier)
      );
    };
    const method = (
      node: t.Node,
      namespace: string,
      member: string,
      sources?: readonly string[],
    ): boolean => {
      node = unwrap(node);
      return (
        t.isMemberExpression(node) &&
        !node.computed &&
        t.isIdentifier(node.property, { name: member }) &&
        native(node.object, namespace, sources)
      );
    };
    const initialized = (node: t.Node): t.Node | undefined => {
      const value = binding(node);
      return value?.kind === 'const' && t.isVariableDeclarator(value.path.node)
        ? (value.path.node.init ?? undefined)
        : undefined;
    };
    const moduleFor = (node: t.Node) => {
      const value = imported(node);
      if (value == null) return undefined;
      const input = owners.get(node)?.resolveImport?.(value.specifier);
      return input != null
        ? { module: load(input), name: value.name }
        : undefined;
    };
    const exported = (module: ApiModule, name: string): t.Node | undefined => {
      for (const statement of module.file.program.body) {
        if (
          !t.isExportNamedDeclaration(statement) ||
          statement.exportKind === 'type'
        )
          continue;
        if (t.isVariableDeclaration(statement.declaration)) {
          for (const decl of statement.declaration.declarations)
            if (t.isIdentifier(decl.id, { name })) return decl.id;
        }
        if (statement.source == null) {
          const specifier = statement.specifiers.find(
            element =>
              t.isExportSpecifier(element) &&
              element.exportKind !== 'type' &&
              (t.isIdentifier(element.exported)
                ? element.exported.name
                : element.exported.value) === name,
          );
          if (t.isExportSpecifier(specifier)) return specifier.local;
        }
      }
      return undefined;
    };
    const externalValue = (node: t.Node): t.Node | undefined => {
      const value = moduleFor(node);
      return value != null ? exported(value.module, value.name) : undefined;
    };
    const apiIdentity = (
      node: t.Node,
      seen = new Set<t.Node>(),
    ): string | undefined => {
      node = unwrap(node);
      if (seen.has(node)) return undefined;
      seen.add(node);
      const value = imported(node);
      if (value != null) {
        if (!value.specifier.startsWith('.')) return undefined;
        const module = moduleFor(node);
        const exportedValue = module && exported(module.module, module.name);
        if (exportedValue != null) return apiIdentity(exportedValue, seen);
        // Missing exports remain the full typecheck's diagnostic. Keep the
        // named import's identity, never conflate different contract bindings.
        if (
          module != null &&
          /(?:^|\/)shared\/(?:api|rpc)\.ts$/u.test(value.specifier)
        )
          return `${module.module.id}:import:${value.name}`;
        if (
          owners.get(node)?.resolveImport == null &&
          /(?:^|\/)shared\/(?:api|rpc)\.ts$/u.test(value.specifier)
        )
          return `${value.specifier}:${value.name}`;
        return undefined;
      }
      const init = initialized(node);
      if (init != null && t.isIdentifier(unwrap(init)))
        return apiIdentity(init, seen);
      const valueBinding = binding(node);
      return valueBinding != null
        ? `${owners.get(valueBinding.path.node)?.id}:${valueBinding.identifier.start}`
        : undefined;
    };
    const properties = (node: t.Node): Map<string, t.Node> | undefined => {
      node = unwrap(node);
      if (!t.isObjectExpression(node)) return undefined;
      const result = new Map<string, t.Node>();
      for (const prop of node.properties) {
        if (
          !t.isObjectProperty(prop) ||
          prop.computed ||
          !t.isIdentifier(prop.key) ||
          result.has(prop.key.name)
        )
          return undefined;
        result.set(prop.key.name, prop.value);
      }
      return result;
    };
    const active = new Set<t.Node>();
    const guarded = (
      node: t.Node,
      check: (node: t.Node) => boolean,
    ): boolean => {
      node = unwrap(node);
      if (active.has(node) || active.size > 128) return false;
      active.add(node);
      try {
        return check(node);
      } finally {
        active.delete(node);
      }
    };
    const layerSources = [edge, 'effect', 'effect/Layer'];
    const returned = (body: t.BlockStatement | t.Expression) => {
      if (!t.isBlockStatement(body)) return body;
      const statements = body.body;
      const last = statements.at(-1);
      return statements
        .slice(0, -1)
        .every(
          statement =>
            t.isVariableDeclaration(statement) ||
            t.isTSTypeAliasDeclaration(statement) ||
            t.isTSInterfaceDeclaration(statement),
        ) && t.isReturnStatement(last)
        ? last.argument
        : undefined;
    };
    const pipe = (
      node: t.CallExpression,
      check: (node: t.Node) => boolean,
      requestProvisioning = false,
    ): boolean =>
      t.isMemberExpression(node.callee) &&
      !node.callee.computed &&
      t.isIdentifier(node.callee.property, { name: 'pipe' }) &&
      check(node.callee.object) &&
      node.arguments.every(
        argument =>
          method(argument, 'Layer', 'orDie', layerSources) ||
          (t.isCallExpression(argument) &&
            ((method(argument.callee, 'Layer', 'provide', layerSources) &&
              argument.arguments.length > 0) ||
              (requestProvisioning &&
                method(argument.callee, 'HttpRouter', 'provideRequest') &&
                argument.arguments.length === 1))),
      );
    const handled = (node: t.Node): boolean => {
      node = unwrap(node);
      if (!t.isArrowFunctionExpression(node) && !t.isFunctionExpression(node))
        return false;
      const parameter = node.params[0];
      if (!t.isIdentifier(parameter)) return false;
      const body = returned(node.body);
      const chain = (value: t.Node, count = 0): boolean => {
        value = unwrap(value);
        if (t.isIdentifier(value))
          return count > 0 && declaration(value) === parameter;
        return (
          t.isCallExpression(value) &&
          t.isMemberExpression(value.callee) &&
          !value.callee.computed &&
          t.isIdentifier(value.callee.property) &&
          ['handle', 'handleRaw'].includes(value.callee.property.name) &&
          value.arguments.length === 2 &&
          chain(value.callee.object, count + 1)
        );
      };
      return body != null && chain(body);
    };
    const handlerCounts = new Map<t.Node, Map<string, number>>();
    const handlerCount = (node: t.Node, api: string): number | undefined => {
      node = unwrap(node);
      const cached = handlerCounts.get(node)?.get(api);
      if (cached !== undefined) return cached;
      let count: number | undefined;
      const valid = guarded(node, node => {
        const init = initialized(node) ?? externalValue(node);
        if (init != null) {
          count = handlerCount(init, api);
          return count !== undefined;
        }
        if (method(node, 'Layer', 'empty', layerSources)) {
          count = 0;
          return true;
        }
        if (!t.isCallExpression(node)) return false;
        if (
          pipe(node, value => {
            count = handlerCount(value, api);
            return count !== undefined;
          })
        )
          return true;
        if (method(node.callee, 'Layer', 'mergeAll', layerSources)) {
          const counts = node.arguments.map(argument =>
            handlerCount(argument, api),
          );
          if (counts.length === 0 || counts.some(value => value === undefined))
            return false;
          count = counts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
          return true;
        }
        const group =
          method(node.callee, 'HttpApiBuilder', 'group') &&
          node.arguments.length === 3 &&
          node.arguments[0] !== undefined &&
          apiIdentity(node.arguments[0]) === api &&
          node.arguments[2] !== undefined &&
          handled(node.arguments[2]);
        if (group) count = 1;
        return group;
      });
      // Router branches contribute no API groups, but remain part of the same
      // composed Layer. Prove them as transports, never as arbitrary layers.
      if (!valid) {
        if (!transport(node)) return undefined;
        count = 0;
      }
      if (count === undefined) return undefined;
      const counts = handlerCounts.get(node) ?? new Map<string, number>();
      counts.set(api, count);
      handlerCounts.set(node, counts);
      return count;
    };
    const handlers = (node: t.Node, api: string): boolean =>
      (handlerCount(node, api) ?? 0) > 0;
    const effectSources = [edge, 'effect', 'effect/Effect'];
    type RouteFunction =
      t.ArrowFunctionExpression | t.FunctionExpression | t.FunctionDeclaration;
    const routeFunctionNode = (node: t.Node): node is RouteFunction =>
      t.isArrowFunctionExpression(node) ||
      t.isFunctionExpression(node) ||
      t.isFunctionDeclaration(node);
    /** The value an immutable owner-local alias names, without evaluating application code. */
    const routeValue = (node: t.Node, seen = new Set<t.Node>()): t.Node => {
      node = unwrap(node);
      if (seen.has(node) || seen.size >= 128) return node;
      seen.add(node);
      const init = initialized(node) ?? externalValue(node);
      if (init != null) return routeValue(init, seen);
      const decl = declaration(node);
      return t.isFunctionDeclaration(decl) ? decl : node;
    };
    /**
     * A local factory's callbacks are only as fixed as the outer bindings it
     * reads: a reassigned or mutated capture could swap the callback, or the
     * value it snapshots, after this proof.
     */
    const immutableCaptures = (factory: RouteFunction): boolean => {
      let immutable = true;
      t.traverseFast(factory, node => {
        if (!immutable || !t.isIdentifier(node)) return;
        const nodePath = paths.get(node);
        if (nodePath?.isReferencedIdentifier() !== true) return;
        // Type positions are erased: `typeof active` captures nothing at runtime.
        const owner = nodePath.findParent(
          parent =>
            parent.node === factory ||
            t.isTSType(parent.node) ||
            t.isTSTypeAliasDeclaration(parent.node) ||
            t.isTSInterfaceDeclaration(parent.node),
        );
        if (owner != null && owner.node !== factory) return;
        const outer = nodePath.scope.getBinding(node.name);
        if (
          outer != null &&
          outer.path.findParent(parent => parent.node === factory) == null &&
          binding(node) === undefined
        )
          immutable = false;
      });
      return immutable;
    };
    /** Every callback executed by a supported Effect.fn result transform. */
    const routeTransform = (
      node: t.Node,
    ): readonly RouteFunction[] | undefined => {
      const value = routeValue(node);
      if (!t.isCallExpression(value)) return undefined;
      if (
        method(value.callee, 'Effect', 'catchTag', effectSources) &&
        value.arguments.length === 2 &&
        value.arguments[0] !== undefined &&
        t.isStringLiteral(routeValue(value.arguments[0]))
      ) {
        if (value.arguments[1] === undefined) return undefined;
        const recovery = routeValue(value.arguments[1]);
        return routeFunctionNode(recovery) ? [recovery] : undefined;
      }
      if (
        method(value.callee, 'Effect', 'match', effectSources) &&
        value.arguments.length === 1
      ) {
        if (value.arguments[0] === undefined) return undefined;
        const options = properties(routeValue(value.arguments[0]));
        const failure = options?.get('onFailure');
        const success = options?.get('onSuccess');
        const callbacks =
          options?.size === 2 && failure != null && success != null
            ? [routeValue(failure), routeValue(success)]
            : undefined;
        return callbacks?.every(routeFunctionNode) === true
          ? callbacks
          : undefined;
      }
      return undefined;
    };
    /**
     * A route handler function, or an `Effect.fn(body, ...transforms)` /
     * `Effect.fn(name)(body, ...transforms)` one: the body first, then each
     * result-transform callback, so lexical captures stay attributable to them.
     */
    const routeFunctions = (
      node: t.Node,
      seen = new Set<t.Node>(),
    ): readonly RouteFunction[] | undefined => {
      const value = routeValue(node);
      if (seen.has(value) || seen.size >= 128) return undefined;
      seen.add(value);
      if (routeFunctionNode(value)) return [value];
      if (!t.isCallExpression(value)) return undefined;
      const factory = unwrap(value.callee);
      const traced =
        method(factory, 'Effect', 'fn', effectSources) ||
        (t.isCallExpression(factory) &&
          method(factory.callee, 'Effect', 'fn', effectSources) &&
          factory.arguments.length === 1 &&
          factory.arguments[0] !== undefined &&
          t.isStringLiteral(routeValue(factory.arguments[0])));
      if (!traced) {
        const local = routeValue(factory);
        if (
          !routeFunctionNode(local) ||
          local.async === true ||
          local.generator === true ||
          !immutableCaptures(local)
        )
          return undefined;
        const result = returned(local.body);
        return result != null ? routeFunctions(result, seen) : undefined;
      }
      if (value.arguments.length === 0) return undefined;
      const [body, ...transforms] = value.arguments;
      if (body === undefined) return undefined;
      const bodyValue = routeValue(body);
      const callbacks = transforms.map(routeTransform);
      return routeFunctionNode(bodyValue) &&
        callbacks.every(
          (functions): functions is readonly RouteFunction[] =>
            functions !== undefined,
        )
        ? [bodyValue, ...callbacks.flat()]
        : undefined;
    };
    /** The handler functions of a static `HttpRouter.add(method, path, handler)` route. */
    const routeHandler = (
      node: t.Node,
    ): readonly RouteFunction[] | undefined => {
      node = unwrap(node);
      if (
        !t.isCallExpression(node) ||
        !method(node.callee, 'HttpRouter', 'add') ||
        node.arguments.length !== 3
      )
        return undefined;
      if (
        node.arguments[0] === undefined ||
        node.arguments[1] === undefined ||
        node.arguments[2] === undefined
      )
        return undefined;
      const verb = routeValue(node.arguments[0]);
      const route = routeValue(node.arguments[1]);
      return t.isStringLiteral(verb) &&
        httpRouteMethods.has(verb.value) &&
        t.isStringLiteral(route) &&
        (route.value.startsWith('/') || route.value === '*')
        ? routeFunctions(node.arguments[2])
        : undefined;
    };
    /** A named, non-namespace import: a service tag or Effect value. */
    const effectReference = (node: t.Node): boolean =>
      guarded(node, node => {
        const init = initialized(node);
        if (init != null)
          return t.isIdentifier(unwrap(init)) && effectReference(init);
        const value = imported(node);
        return value !== undefined && !value.namespace;
      });
    /** `service => HttpRouter.add(...)` whose handler captures `service`. */
    const capturedRouteFactory = (node: t.Node): boolean =>
      guarded(node, node => {
        const init = initialized(node) ?? externalValue(node);
        if (init != null) return capturedRouteFactory(init);
        if (
          !t.isArrowFunctionExpression(node) ||
          node.async ||
          node.params.length !== 1 ||
          !t.isIdentifier(node.params[0]) ||
          t.isBlockStatement(node.body)
        )
          return false;
        const functions = routeHandler(node.body);
        const parameter = binding(node.params[0]);
        return (
          functions !== undefined &&
          parameter !== undefined &&
          parameter.referencePaths.some(
            reference =>
              reference.findParent(path =>
                functions.some(handler => path.node === handler),
              ) != null,
          )
        );
      });
    /** `Effect.map(service, factory)` or `service.pipe(Effect.map(factory))`. */
    const capturedTransport = (node: t.Node): boolean =>
      guarded(node, node => {
        const init = initialized(node);
        if (init != null) return capturedTransport(init);
        if (!t.isCallExpression(node)) return false;
        if (method(node.callee, 'Effect', 'map', effectSources))
          return (
            node.arguments.length === 2 &&
            node.arguments[0] !== undefined &&
            effectReference(node.arguments[0]) &&
            node.arguments[1] !== undefined &&
            capturedRouteFactory(node.arguments[1])
          );
        if (
          !t.isMemberExpression(node.callee) ||
          node.callee.computed ||
          !t.isIdentifier(node.callee.property, { name: 'pipe' }) ||
          node.arguments.length !== 1 ||
          !effectReference(node.callee.object)
        )
          return false;
        if (node.arguments[0] === undefined) return false;
        const map = unwrap(node.arguments[0]);
        return (
          t.isCallExpression(map) &&
          method(map.callee, 'Effect', 'map', effectSources) &&
          map.arguments.length === 1 &&
          map.arguments[0] !== undefined &&
          capturedRouteFactory(map.arguments[0])
        );
      });
    /**
     * A transport Layer: CORS, literal routes, or a route that captures a
     * service through `Layer.unwrap`. The captured service must be provided
     * explicitly where the transport is composed.
     */
    const transport = (node: t.Node, provided = false): boolean =>
      guarded(node, node => {
        const init = initialized(node) ?? externalValue(node);
        if (init != null) return transport(init, provided);
        if (!t.isCallExpression(node))
          return method(node, 'Layer', 'empty', layerSources);
        const providedHere =
          provided ||
          node.arguments.some(
            argument =>
              t.isCallExpression(argument) &&
              method(argument.callee, 'Layer', 'provide', layerSources) &&
              argument.arguments.length === 1,
          );
        return (
          pipe(node, value => transport(value, providedHere), true) ||
          routeHandler(node) !== undefined ||
          (provided &&
            method(node.callee, 'Layer', 'unwrap', layerSources) &&
            node.arguments.length === 1 &&
            node.arguments[0] !== undefined &&
            capturedTransport(node.arguments[0])) ||
          method(node.callee, 'HttpRouter', 'cors') ||
          (method(node.callee, 'Layer', 'succeed', layerSources) &&
            node.arguments.length === 2) ||
          (method(node.callee, 'Logger', 'layer', [
            'effect',
            'effect/Logger',
          ]) &&
            node.arguments.length === 1) ||
          (method(node.callee, 'Layer', 'mergeAll', layerSources) &&
            node.arguments.length > 0 &&
            node.arguments.every(argument => transport(argument, provided)))
        );
      });
    const directLayer = (node: t.Node, api: string): boolean =>
      guarded(node, node => {
        const init = initialized(node);
        if (init != null) return directLayer(init, api);
        if (
          !t.isCallExpression(node) ||
          !t.isMemberExpression(node.callee) ||
          node.callee.computed ||
          !t.isIdentifier(node.callee.property, { name: 'pipe' })
        )
          return false;
        const base = unwrap(node.callee.object);
        return (
          t.isCallExpression(base) &&
          method(base.callee, 'HttpApiBuilder', 'layer') &&
          base.arguments.length === 1 &&
          base.arguments[0] !== undefined &&
          apiIdentity(base.arguments[0]) === api &&
          node.arguments.length > 0 &&
          node.arguments.every(
            argument =>
              t.isCallExpression(argument) &&
              method(argument.callee, 'Layer', 'provide', layerSources) &&
              argument.arguments.length === 1 &&
              argument.arguments[0] !== undefined &&
              handlers(argument.arguments[0], api),
          )
        );
      });
    const rpc = (values: Map<string, t.Node>): boolean => {
      const api = values.get('api');
      const apiLayer = values.get('layer');
      const apiInit = api && (initialized(api) ?? unwrap(api));
      if (
        apiInit == null ||
        !t.isCallExpression(apiInit) ||
        !method(apiInit.callee, 'HttpApi', 'make') ||
        apiInit.arguments.length !== 1 ||
        apiLayer == null ||
        !transport(apiLayer)
      )
        return false;
      const config = values.get('rpc');
      const fields = config && properties(config);
      const route = fields?.get('path');
      const serialization = fields?.get('serialization');
      if (
        !t.isStringLiteral(route, { value: '/rpc' }) ||
        !t.isStringLiteral(serialization, { value: 'json' })
      )
        return false;
      const group = fields?.get('group');
      const layer = fields?.get('layer');
      const value = group && imported(group);
      if (
        group == null ||
        layer == null ||
        value?.specifier !== '../shared/rpc.ts'
      )
        return false;
      const groupValue = externalValue(group);
      const groupInit = groupValue && initialized(groupValue);
      if (
        groupInit == null ||
        !t.isCallExpression(groupInit) ||
        !method(groupInit.callee, 'RpcGroup', 'make', [
          'effect/rpc',
          '@modern-js/bff-effect/effect-client',
        ])
      )
        return false;
      const layerInit = initialized(layer) ?? unwrap(layer);
      if (
        !t.isCallExpression(layerInit) ||
        !t.isMemberExpression(layerInit.callee) ||
        layerInit.callee.computed ||
        !t.isIdentifier(layerInit.callee.property, { name: 'toLayer' }) ||
        apiIdentity(layerInit.callee.object) !== apiIdentity(group) ||
        layerInit.arguments.length !== 1
      )
        return false;
      if (layerInit.arguments[0] === undefined) return false;
      const implementation = unwrap(layerInit.arguments[0]);
      if (
        !t.isCallExpression(implementation) ||
        !t.isMemberExpression(implementation.callee) ||
        implementation.callee.computed ||
        !t.isIdentifier(implementation.callee.property, { name: 'of' }) ||
        apiIdentity(implementation.callee.object) !== apiIdentity(group) ||
        implementation.arguments.length !== 1
      )
        return false;
      if (implementation.arguments[0] === undefined) return false;
      const entries = properties(implementation.arguments[0]);
      return (
        entries !== undefined &&
        entries.size > 0 &&
        [...entries.values()].every(
          value =>
            t.isArrowFunctionExpression(value) || t.isFunctionExpression(value),
        )
      );
    };
    const runtime = (node: t.Node): boolean =>
      guarded(node, node => {
        const init = initialized(node);
        if (init != null) return runtime(init);
        if (!t.isCallExpression(node)) return false;
        const value = imported(node.callee);
        if (
          (value?.name === 'defineEffectBff' &&
            [edge, nodeRuntime].includes(value.specifier)) ||
          (value?.name === 'assembleEffectBffRuntime' &&
            value.specifier === assembly)
        ) {
          if (node.arguments.length !== 1) return false;
          if (node.arguments[0] === undefined) return false;
          const values = properties(node.arguments[0]);
          if (values == null) return false;
          if (value.name === 'defineEffectBff' && values.has('rpc'))
            return rpc(values);
          const api = values.get('api');
          const apiBinding = api && imported(api);
          if (api == null || apiBinding?.specifier !== '../shared/api.ts')
            return false;
          const identity = apiIdentity(api);
          if (identity === undefined || identity === '') return false;
          const layer = values.get(
            value.name === 'defineEffectBff' ? 'layer' : 'handlers',
          );
          const extra = values.get('transport');
          return (
            layer !== undefined &&
            (value.name === 'defineEffectBff'
              ? directLayer(layer, identity)
              : handlers(layer, identity)) &&
            (extra === undefined || transport(extra))
          );
        }
        // Dependency parameters do not establish topology: the returned root,
        // API and handler bindings must still be proven from lexical source.
        // Only straight-line factories prove all return paths.
        const decl = declaration(node.callee);
        const factory =
          decl != null && t.isFunctionDeclaration(decl)
            ? decl
            : initialized(node.callee);
        if (
          factory == null ||
          (!t.isFunctionDeclaration(factory) &&
            !t.isArrowFunctionExpression(factory) &&
            !t.isFunctionExpression(factory)) ||
          factory.body == null
        )
          return false;
        const result = returned(factory.body);
        return result != null && runtime(result);
      });
    const root = entry.file.program.body.find(statement =>
      t.isExportDefaultDeclaration(statement),
    );
    return root != null && runtime(root.declaration) ? undefined : failure;
  } catch (cause) {
    if (cause instanceof SourceSyntaxError) return failure;
    const message =
      typeof cause === 'object' &&
      cause !== null &&
      'message' in cause &&
      typeof cause.message === 'string'
        ? cause.message
        : String(cause);
    throw new Error(`Strict Effect API analysis failed: ${message}`, { cause });
  }
}
