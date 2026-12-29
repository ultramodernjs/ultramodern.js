import fs from 'node:fs';
import * as t from '@babel/types';
import { baselinePublicIdentityIsExact } from './microvertical-api-owner.ts';
import {
  createModuleGraph,
  exportedConst,
  localConst,
  type ModuleGraph,
  propertyName,
  type SourceModule,
} from './module-graph.ts';
import { SourceSyntaxError, unwrapExpression } from './source-analysis.ts';

type Node = t.Node;
type Expression = t.Node;
type SourceFile = t.File;
type VariableDeclaration = t.VariableDeclarator;
type PropertyAssignment = t.ObjectProperty;
type ObjectLiteralExpression = t.ObjectExpression;
type ObjectLiteralElementLike =
  t.ObjectMethod | t.ObjectProperty | t.SpreadElement;
type CallExpression = t.CallExpression;
/** The graph a contract validation reads, rooted at the contract module. */
type ContractGraph = ModuleGraph & { readonly root: SourceModule };

/** `order-items` -> `orderItems`: the stem as contract export names spell it. */
export const camelCaseStem = (stem: string): string =>
  stem.replaceAll(/-([a-z0-9])/gu, (_match, letter: string) =>
    letter.toUpperCase(),
  );

/** `order-items` -> `OrderItems`. */
export const pascalCaseStem = (stem: string): string => {
  const camelStem = camelCaseStem(stem);
  return `${camelStem.slice(0, 1).toUpperCase()}${camelStem.slice(1)}`;
};

const identifierName = (node: Node | undefined): string | undefined =>
  node !== undefined && t.isIdentifier(node) ? node.name : undefined;

const accessPath = (node: Expression): readonly string[] | undefined => {
  if (t.isIdentifier(node)) {
    return [node.name];
  }
  if (
    t.isMemberExpression(node) &&
    !node.computed &&
    t.isIdentifier(node.property)
  ) {
    const parent = accessPath(node.object);
    return parent === undefined ? undefined : [...parent, node.property.name];
  }
  return undefined;
};

const isAccessPath = (node: Expression, expected: readonly string[]): boolean =>
  accessPath(node)?.join('.') === expected.join('.');

const stringLiteral = (
  expression: Expression | null | undefined,
): string | undefined => {
  if (expression == null) {
    return undefined;
  }
  const unwrapped = unwrapExpression(expression);
  return t.isStringLiteral(unwrapped) ? unwrapped.value : undefined;
};

const numericLiteral = (
  expression: Expression | null | undefined,
): number | undefined => {
  if (expression == null) {
    return undefined;
  }
  const unwrapped = unwrapExpression(expression);
  return t.isNumericLiteral(unwrapped) ? Number(unwrapped.value) : undefined;
};

const callExpression = (
  expression: Expression | null | undefined,
  callee: readonly string[],
): CallExpression | undefined => {
  if (expression == null) {
    return undefined;
  }
  const unwrapped = unwrapExpression(expression);
  return t.isCallExpression(unwrapped) && isAccessPath(unwrapped.callee, callee)
    ? unwrapped
    : undefined;
};

const objectLiteral = (
  expression: Expression | null | undefined,
): ObjectLiteralExpression | undefined => {
  if (expression == null) {
    return undefined;
  }
  const unwrapped = unwrapExpression(expression);
  return t.isObjectExpression(unwrapped) ? unwrapped : undefined;
};

const propertyAssignments = (
  properties: readonly ObjectLiteralElementLike[],
): ReadonlyMap<string, PropertyAssignment> | undefined => {
  const assignments = new Map<string, PropertyAssignment>();
  for (const property of properties) {
    if (
      !t.isObjectProperty(property) ||
      property.computed ||
      property.shorthand
    ) {
      return undefined;
    }
    const name = propertyName(property.key);
    if (name === undefined || assignments.has(name)) {
      return undefined;
    }
    assignments.set(name, property);
  }
  return assignments;
};

const exactCall = (
  expression: Expression | null | undefined,
  callee: readonly string[],
  argumentCount: number,
): CallExpression | undefined => {
  const call = callExpression(expression, callee);
  return call?.arguments.length === argumentCount ? call : undefined;
};

interface SharedSchemaObject {
  readonly assignments: ReadonlyMap<string, PropertyAssignment>;
  readonly identity: boolean;
}

const sharedSchemaObject = (
  declaration: VariableDeclaration | undefined,
  sharedSchemaName: string,
  protectedFields: readonly string[],
): SharedSchemaObject | undefined => {
  if (declaration?.init == null) {
    return undefined;
  }
  const initializer = unwrapExpression(declaration.init);
  if (t.isIdentifier(initializer) && initializer.name === sharedSchemaName) {
    return { assignments: new Map(), identity: true };
  }
  const struct = exactCall(initializer, ['Schema', 'Struct'], 1);
  const schemaObject = objectLiteral(struct?.arguments[0]);
  if (schemaObject === undefined) {
    return undefined;
  }
  const spreads = schemaObject.properties.filter(t.isSpreadElement);
  const assignments = propertyAssignments(
    schemaObject.properties.filter(property => !t.isSpreadElement(property)),
  );
  if (
    spreads.length !== 1 ||
    !spreads.every(spread =>
      isAccessPath(spread.argument, [sharedSchemaName, 'fields']),
    ) ||
    assignments === undefined ||
    protectedFields.some(field => assignments.has(field))
  ) {
    return undefined;
  }
  return { assignments, identity: false };
};

interface DirectCallChain {
  readonly base: CallExpression;
  readonly methods: readonly {
    readonly arguments: readonly Expression[];
    readonly name: string;
  }[];
}

const directCallChain = (
  expression: Expression | null | undefined,
): DirectCallChain | undefined => {
  if (expression == null) {
    return undefined;
  }
  let current = unwrapExpression(expression);
  const methods: {
    readonly arguments: readonly Expression[];
    readonly name: string;
  }[] = [];
  while (
    t.isCallExpression(current) &&
    t.isMemberExpression(current.callee) &&
    !current.callee.computed &&
    t.isIdentifier(current.callee.property) &&
    !t.isIdentifier(current.callee.object)
  ) {
    methods.unshift({
      arguments: current.arguments,
      name: current.callee.property.name,
    });
    current = unwrapExpression(current.callee.object);
  }
  if (!t.isCallExpression(current)) {
    return undefined;
  }
  return { base: current, methods };
};

const brandedStringSchemaIsExact = (
  declaration: VariableDeclaration | undefined,
  brand: string,
): boolean => {
  const initializer = declaration?.init;
  if (initializer == null) {
    return false;
  }
  const pipeCall = unwrapExpression(initializer);
  if (
    !t.isCallExpression(pipeCall) ||
    !t.isMemberExpression(pipeCall.callee) ||
    pipeCall.callee.computed ||
    !t.isIdentifier(pipeCall.callee.property, { name: 'pipe' }) ||
    !isAccessPath(pipeCall.callee.object, ['Schema', 'String']) ||
    pipeCall.arguments.length !== 1
  ) {
    return false;
  }
  const brandCall = exactCall(pipeCall.arguments[0], ['Schema', 'brand'], 1);
  return stringLiteral(brandCall?.arguments[0]) === brand;
};

const importedRuntimeNames = (
  statement: Node,
  expectedPackage: string,
): readonly string[] => {
  if (
    !t.isImportDeclaration(statement) ||
    statement.source.value !== expectedPackage ||
    statement.importKind === 'type'
  )
    return [];
  return statement.specifiers.flatMap(value =>
    t.isImportSpecifier(value) &&
    value.importKind !== 'type' &&
    t.isIdentifier(value.imported) &&
    value.imported.name === value.local.name
      ? [value.local.name]
      : [],
  );
};

const importsExactBindings = (
  sourceFile: SourceFile,
  expectedPackage: string,
  expectedBindings: readonly string[],
): boolean => {
  const names = new Set(
    sourceFile.program.body.flatMap(statement =>
      importedRuntimeNames(statement, expectedPackage),
    ),
  );
  return expectedBindings.every(name => names.has(name));
};

const baselineBindings = [
  'MicroVerticalBuildMarkerSchema',
  'MicroVerticalReadinessSchema',
  'createMicroVerticalOperationContext',
] as const;

const importsSharedBaselinePrimitives = (
  sourceFile: SourceFile,
  expectedPackage: string,
): boolean =>
  importsExactBindings(sourceFile, expectedPackage, baselineBindings);

const singleAddedArgument = (
  expression: Expression | null | undefined,
  factory: readonly string[],
  names: readonly string[],
): Expression | undefined => {
  const chain = directCallChain(expression);
  if (chain === undefined || !isAccessPath(chain.base.callee, factory)) {
    return undefined;
  }
  const [method] = chain.methods;
  if (
    chain.base.arguments.length !== 1 ||
    !names.includes(stringLiteral(chain.base.arguments[0]) ?? '') ||
    chain.methods.length !== 1 ||
    method?.name !== 'add' ||
    method.arguments.length !== 1
  ) {
    return undefined;
  }
  return method.arguments[0];
};

/**
 * The `HttpApiGroup` a root-module binding names: the group itself, or the
 * root-module `const` it is declared in. Only root-module bindings qualify, so
 * the readiness schema the group names is the root's own.
 */
const rootGroupExpression = (
  graph: ContractGraph,
  expression: Expression | undefined,
): Expression | undefined => {
  if (expression === undefined) return undefined;
  const node = unwrapExpression(expression);
  if (!t.isIdentifier(node)) return node;
  const resolved = graph.resolve(graph.root, node.name, 'local');
  return resolved?.kind === 'declaration' && resolved.module === graph.root
    ? unwrapExpression(resolved.expression)
    : undefined;
};

/** Follow only annotation receivers; metadata can contain unrelated API calls. */
const endpointAnnotationReceiver = (
  node: Expression,
): Expression | undefined => {
  if (
    !t.isCallExpression(node) ||
    !t.isMemberExpression(node.callee) ||
    node.callee.computed ||
    !t.isIdentifier(node.callee.property)
  )
    return undefined;
  const method = node.callee.property.name;
  return (method === 'annotate' || method === 'annotateMerge') &&
    node.arguments.length === (method === 'annotate' ? 2 : 1) &&
    node.arguments.every(argument => !t.isSpreadElement(argument))
    ? node.callee.object
    : undefined;
};

/** Keep the foundation endpoint in the root module that owns its schema. */
const rootEndpointExpression = (
  graph: ContractGraph,
  expression: Expression | undefined,
): Expression | undefined => {
  const seen = new Set<Node>();
  let node = expression;
  while (node !== undefined && seen.size < 128) {
    node = unwrapExpression(node);
    if (seen.has(node)) return undefined;
    seen.add(node);
    const receiver = endpointAnnotationReceiver(node);
    if (receiver !== undefined) node = receiver;
    else if (t.isIdentifier(node)) node = rootGroupExpression(graph, node);
    else return node;
  }
  return undefined;
};

/** The foundation group the exported foundation API composes, when exact. */
const foundationGroup = (
  graph: ContractGraph,
  declaration: VariableDeclaration | undefined,
  stem: string,
  readinessSchemaName?: string,
): { readonly group: Expression; readonly success: Expression } | undefined => {
  const group = rootGroupExpression(
    graph,
    singleAddedArgument(
      declaration?.init,
      ['HttpApi', 'make'],
      [
        `${pascalCaseStem(stem)}FoundationApi`,
        `${pascalCaseStem(stem)}ApiFoundation`,
      ],
    ),
  );
  const endpointExpression = singleAddedArgument(
    group,
    ['HttpApiGroup', 'make'],
    ['foundation'],
  );
  const endpoint = exactCall(
    rootEndpointExpression(graph, endpointExpression),
    ['HttpApiEndpoint', 'get'],
    3,
  );
  const endpointOptions = objectLiteral(endpoint?.arguments[2]);
  const endpointProperties =
    endpointOptions === undefined
      ? undefined
      : propertyAssignments(endpointOptions.properties);
  const success = endpointProperties?.get('success')?.value;
  return group !== undefined &&
    endpoint !== undefined &&
    stringLiteral(endpoint.arguments[0]) === 'readiness' &&
    stringLiteral(endpoint.arguments[1]) === `/${stem}/readiness` &&
    endpointProperties?.size === 1 &&
    success !== undefined &&
    (readinessSchemaName === undefined ||
      identifierName(success) === readinessSchemaName)
    ? { group, success }
    : undefined;
};

const nativeIdentity = (
  graph: ContractGraph,
  module: SourceModule,
  node: Node,
): boolean => {
  const value = graph.resolveReference(module, node);
  return (
    value?.kind === 'external' &&
    value.name === 'identity' &&
    ['effect', 'effect/Function'].includes(value.specifier)
  );
};

/**
 * An owner-local host-health codec: a concrete native Struct with the actual
 * shared build marker, not a claim that unimplemented business checks are ready.
 */
const hostHealthSchemaIsExact = (
  graph: ContractGraph,
  success: Node,
): boolean => {
  const active = new Set<Node>();
  let visits = 0;
  const native = (
    module: SourceModule,
    node: Node,
    name: string,
    sources: readonly string[],
  ) => {
    const binding = graph.resolveReference(module, node);
    return (
      binding?.kind === 'external' &&
      binding.name === name &&
      sources.includes(binding.specifier)
    );
  };
  const schemaSources = [
    'effect',
    'effect/Schema',
    '@modern-js/bff-effect/effect-client',
  ];
  const member = (module: SourceModule, node: Node): string | undefined =>
    t.isMemberExpression(node) &&
    !node.computed &&
    t.isIdentifier(node.property) &&
    native(module, node.object, 'Schema', schemaSources)
      ? node.property.name
      : undefined;
  const resolve = (module: SourceModule, node: Node) =>
    graph.resolveReference(module, node);
  const marker = (
    module: SourceModule,
    node: Node,
    seen = new Set<Node>(),
  ): boolean => {
    if (seen.has(node) || seen.size >= 128) return false;
    seen.add(node);
    const value = resolve(module, node);
    return value?.kind === 'external'
      ? value.name === 'MicroVerticalBuildMarkerSchema' &&
          value.specifier === '@modern-js/bff-effect/microvertical-api'
      : value?.kind === 'declaration' &&
          value.module.boundary === graph.root.boundary &&
          marker(value.module, value.expression, seen);
  };
  const concrete = (
    module: SourceModule,
    expression: Node,
    root = false,
  ): boolean => {
    const node = unwrapExpression(expression);
    if (
      active.has(node) ||
      active.size >= 128 ||
      ++visits > 2048 ||
      module.mutations.length > 0
    )
      return false;
    active.add(node);
    try {
      if (t.isIdentifier(node)) {
        const value = resolve(module, node);
        return (
          value?.kind === 'declaration' &&
          value.module.boundary === graph.root.boundary &&
          concrete(value.module, value.expression, root)
        );
      }
      if (
        !root &&
        ['String', 'Number', 'Boolean', 'Null'].includes(
          member(module, node) ?? '',
        )
      )
        return true;
      if (!t.isCallExpression(node)) return false;
      const schemaFactory = member(module, node.callee);
      if (schemaFactory === 'Struct' && node.arguments.length === 1) {
        const object = objectLiteral(node.arguments[0]);
        const fields = object && propertyAssignments(object.properties);
        return (
          fields !== undefined &&
          fields.size > 0 &&
          (!root || fields.has('marker')) &&
          [...fields].every(([key, field]) =>
            root && key === 'marker'
              ? marker(module, field.value)
              : concrete(module, field.value),
          )
        );
      }
      if (root) return false;
      if (schemaFactory === 'Literal')
        return (
          node.arguments.length > 0 &&
          node.arguments.every(
            argument =>
              t.isStringLiteral(argument) ||
              t.isNumericLiteral(argument) ||
              t.isBooleanLiteral(argument),
          )
        );
      if (schemaFactory === 'Union')
        return (
          node.arguments.length > 0 &&
          node.arguments.every(argument => concrete(module, argument))
        );
      return (
        ['Array', 'optionalKey', 'NullOr'].includes(schemaFactory ?? '') &&
        node.arguments.length === 1 &&
        node.arguments[0] !== undefined &&
        concrete(module, node.arguments[0])
      );
    } finally {
      active.delete(node);
    }
  };
  return concrete(graph.root, success, true);
};

/** Source proof used by Oxlint when a root consumes its concrete codec from an owned module. */
export const microVerticalHostHealthSchemaIsExact = (
  filePath: string,
  source: string,
): boolean => {
  try {
    if (
      !fs.existsSync(filePath) ||
      fs.readFileSync(filePath, 'utf8') !== source
    )
      return false;
    const modules = createModuleGraph();
    const graph: ContractGraph = { ...modules, root: modules.module(filePath) };
    if (
      graph.root.mutations.length > 0 ||
      !importsExactBindings(
        graph.root.file,
        '@modern-js/bff-effect/effect-client',
        ['HttpApi', 'HttpApiEndpoint', 'HttpApiGroup'],
      )
    )
      return false;
    return graph.root.file.program.body.some(statement => {
      if (
        !t.isExportNamedDeclaration(statement) ||
        !t.isVariableDeclaration(statement.declaration)
      )
        return false;
      return statement.declaration.declarations.some(declaration => {
        if (
          !t.isIdentifier(declaration.id) ||
          !declaration.id.name.endsWith('FoundationApi')
        )
          return false;
        const exportStem = declaration.id.name.slice(
          0,
          -'FoundationApi'.length,
        );
        const stem = exportStem.replaceAll(
          /[A-Z]/gu,
          letter => `-${letter.toLowerCase()}`,
        );
        const foundation = foundationGroup(graph, declaration, stem);
        return (
          foundation !== undefined &&
          rootComposesFoundation(
            graph,
            exportedConst(graph.root.file, `${exportStem}Api`),
            stem,
            `${exportStem}FoundationApi`,
            foundation.group,
          ) &&
          hostHealthSchemaIsExact(graph, foundation.success)
        );
      });
    });
  } catch (error) {
    if (error instanceof SourceSyntaxError) return false;
    throw error;
  }
};

/**
 * The root API composes the foundation first: either the foundation API via
 * `addHttpApi`, or its foundation group as the first argument of a flat,
 * variadic `add(foundationGroup, ...groups)`.
 */
const rootComposesFoundation = (
  graph: ContractGraph,
  declaration: VariableDeclaration | undefined,
  stem: string,
  foundationName: string,
  foundation: Expression,
): boolean => {
  const chain = directCallChain(declaration?.init);
  const first = chain?.methods[0];
  const firstArgument = first?.arguments[0];
  return (
    chain !== undefined &&
    isAccessPath(chain.base.callee, ['HttpApi', 'make']) &&
    chain.base.arguments.length === 1 &&
    stringLiteral(chain.base.arguments[0]) === `${pascalCaseStem(stem)}Api` &&
    chain.methods.length > 0 &&
    chain.methods.every((method, index) => {
      // The root may be annotated like any composed API, e.g. with HttpApi.ParseOptions.
      const combinatorArity = nonEndpointCombinators.api[method.name];
      if (combinatorArity !== undefined) {
        return method.arguments.length === combinatorArity;
      }
      if (method.name === 'add') return method.arguments.length > 0;
      return (
        method.arguments.length === 1 &&
        (method.name === 'addHttpApi' ||
          (index === chain.methods.length - 1 &&
            method.name === 'pipe' &&
            method.arguments[0] !== undefined &&
            nativeIdentity(graph, graph.root, method.arguments[0])))
      );
    }) &&
    firstArgument !== undefined &&
    ((first?.name === 'addHttpApi' &&
      identifierName(firstArgument) === foundationName) ||
      (first?.name === 'add' &&
        t.isIdentifier(firstArgument) &&
        rootGroupExpression(graph, firstArgument) === foundation))
  );
};

/**
 * Effect combinators that return the same api/group without adding endpoints,
 * from `effect/http-api`. `prefix` is the one exception that rewrites
 * the routes already collected, so the traversal applies it rather than
 * ignoring it. Anything outside this set is still rejected.
 */
const nonEndpointCombinators: Readonly<
  Record<'api' | 'group', Readonly<Record<string, number>>>
> = {
  api: { annotate: 2, annotateMerge: 1, middleware: 1 },
  group: {
    annotate: 2,
    annotateEndpoints: 2,
    annotateEndpointsMerge: 1,
    annotateMerge: 1,
    middleware: 1,
  },
};

interface ReachableEndpoint {
  readonly group: string;
  readonly name: string;
  readonly method: string;
  readonly routePath: string;
}

/**
 * An endpoint route path: a string literal, or an unmutated `const` string
 * the endpoint's own module declares, possibly through further such aliases.
 * Imports, calls, member lookups and templates stay unresolved.
 */
const routePathValue = (
  graph: ContractGraph,
  module: SourceModule,
  expression: Expression | null | undefined,
): string | undefined => {
  const seen = new Set<Node>();
  let node = expression == null ? undefined : unwrapExpression(expression);
  while (node !== undefined && !seen.has(node) && seen.size < 16) {
    if (t.isStringLiteral(node)) return node.value;
    seen.add(node);
    const resolved = t.isIdentifier(node)
      ? graph.resolveReference(module, node)
      : undefined;
    node =
      resolved?.kind === 'declaration' && resolved.module.path === module.path
        ? unwrapExpression(resolved.expression)
        : undefined;
  }
  return undefined;
};

/** Read only endpoint declarations connected to the exported API, never decoy calls elsewhere. */
const reachableEndpoints = (
  graph: ContractGraph,
  declaration: VariableDeclaration | undefined,
  effectClientPackage: string,
): readonly ReachableEndpoint[] | undefined => {
  const active = new Set<Node>();
  const endpoints: ReachableEndpoint[] = [];
  const identities = new Set<string>();
  const verbs: Readonly<Record<string, string>> = {
    get: 'GET',
    post: 'POST',
    put: 'PUT',
    patch: 'PATCH',
    del: 'DELETE',
    delete: 'DELETE',
    head: 'HEAD',
    options: 'OPTIONS',
  };
  let visits = 0;
  const visit = (
    expression: Expression | null | undefined,
    module: SourceModule,
    kind: 'api' | 'group' | 'endpoint',
    group = '',
  ): boolean => {
    if (expression == null) return false;
    const node = unwrapExpression(expression);
    if (active.has(node) || active.size >= 128 || ++visits > 2048) return false;
    active.add(node);
    try {
      if (t.isIdentifier(node)) {
        const resolved = graph.resolve(module, node.name, 'local');
        return (
          resolved?.kind === 'declaration' &&
          visit(resolved.expression, resolved.module, kind, group)
        );
      }
      if (kind === 'endpoint') {
        const receiver = endpointAnnotationReceiver(node);
        if (receiver !== undefined)
          return visit(receiver, module, 'endpoint', group);
        if (
          !t.isCallExpression(node) ||
          !t.isMemberExpression(node.callee) ||
          node.callee.computed ||
          !t.isIdentifier(node.callee.property)
        )
          return false;
        const methodName = node.callee.property.name;
        if (node.arguments.length < 2 || node.arguments.length > 3)
          return false;
        const nativeBinding = graph.resolveReference(
          module,
          node.callee.object,
        );
        const method =
          nativeBinding?.kind === 'external' &&
          nativeBinding.name === 'HttpApiEndpoint' &&
          [effectClientPackage, 'effect/http-api'].includes(
            nativeBinding.specifier,
          ) &&
          Object.hasOwn(verbs, methodName)
            ? verbs[methodName]
            : undefined;
        const name = stringLiteral(node.arguments[0]);
        const routePath = routePathValue(graph, module, node.arguments[1]);
        if (
          method === undefined ||
          name === undefined ||
          name === '' ||
          routePath === undefined ||
          routePath === ''
        )
          return false;
        const identity = `${group}:${name}`;
        if (identities.has(identity)) return false;
        identities.add(identity);
        endpoints.push({ group, name, method, routePath });
        return true;
      }
      const chain = directCallChain(node);
      if (
        chain == null ||
        !isAccessPath(chain.base.callee, [
          kind === 'api' ? 'HttpApi' : 'HttpApiGroup',
          'make',
        ]) ||
        chain.base.arguments.length !== 1
      )
        return false;
      const name = stringLiteral(chain.base.arguments[0]);
      if (name === undefined || name === '') return false;
      // Everything this chain contributes, so `prefix` can rewrite exactly the
      // routes Effect would rewrite: those already added when it is applied.
      const chainStart = endpoints.length;
      const combinators = nonEndpointCombinators[kind];
      return chain.methods.every(method => {
        if (method.name === 'prefix') {
          const prefix = stringLiteral(method.arguments[0]);
          if (method.arguments.length !== 1 || prefix?.startsWith('/') !== true)
            return false;
          for (let index = chainStart; index < endpoints.length; index += 1) {
            const endpoint = endpoints[index]!;
            endpoints[index] = {
              ...endpoint,
              routePath: `${prefix}${endpoint.routePath}`,
            };
          }
          return true;
        }
        const combinatorArity = combinators[method.name];
        if (combinatorArity !== undefined)
          return method.arguments.length === combinatorArity;
        // Effect's `add` is variadic: `add(a, b)` and `add(a, ...more)`.
        if (method.name === 'add')
          return (
            method.arguments.length > 0 &&
            method.arguments.every(argument =>
              visitAdded(
                argument,
                module,
                kind === 'api' ? 'group' : 'endpoint',
                kind === 'group' ? name : '',
              ),
            )
          );
        if (method.arguments.length !== 1 || method.arguments[0] === undefined)
          return false;
        if (method.name === 'pipe')
          return nativeIdentity(graph, module, method.arguments[0]);
        return (
          kind === 'api' &&
          method.name === 'addHttpApi' &&
          visit(method.arguments[0], module, 'api')
        );
      });
    } finally {
      active.delete(node);
    }
  };
  /**
   * One `add` argument. A spread must name an array literal, inline or as a
   * `const` reached through the module graph (e.g. a generated
   * `generatedGroups` list); every element is then an added argument of the
   * module that declares the array.
   */
  const visitAdded = (
    argument: Node,
    module: SourceModule,
    kind: 'group' | 'endpoint',
    group: string,
  ): boolean => {
    if (!t.isSpreadElement(argument))
      return visit(argument, module, kind, group);
    let node = unwrapExpression(argument.argument);
    let owner = module;
    if (t.isIdentifier(node)) {
      const resolved = graph.resolve(module, node.name, 'local');
      if (resolved?.kind !== 'declaration') return false;
      node = unwrapExpression(resolved.expression);
      owner = resolved.module;
    }
    if (!t.isArrayExpression(node) || active.has(node) || ++visits > 2048)
      return false;
    active.add(node);
    try {
      return node.elements.every(
        element => element !== null && visitAdded(element, owner, kind, group),
      );
    } finally {
      active.delete(node);
    }
  };
  return visit(declaration?.init, graph.root, 'api') ? endpoints : undefined;
};

const operationContextFields = (property: PropertyAssignment) => {
  const constructorCall = exactCall(
    property.value,
    ['createMicroVerticalOperationContext'],
    1,
  );
  const input = objectLiteral(constructorCall?.arguments[0]);
  return input === undefined
    ? undefined
    : propertyAssignments(input.properties);
};

const operationContextIdentity = (
  property: PropertyAssignment,
):
  | {
      readonly method: string;
      readonly operationId: string;
      readonly routePath: string;
    }
  | undefined => {
  const fields = operationContextFields(property);
  const method = stringLiteral(fields?.get('method')?.value);
  const operationId = stringLiteral(fields?.get('operationId')?.value);
  const routePath = stringLiteral(fields?.get('routePath')?.value);
  if (
    fields?.size !== 3 ||
    method === undefined ||
    operationId === undefined ||
    routePath === undefined
  ) {
    return undefined;
  }
  return { method, operationId, routePath };
};

const operationContextIsConstructed = (
  property: PropertyAssignment,
  stem: string,
  propertyKey: string,
  operationPaths: Readonly<Record<string, string>>,
  endpoints: readonly ReachableEndpoint[],
): boolean => {
  const identity = operationContextIdentity(property);
  if (identity === undefined) {
    return false;
  }
  const { method, operationId, routePath } = identity;
  if (
    !/^[A-Z]+$/u.test(method) ||
    !/^\/(?!.*(?:^|\/)\.\.?\/)[^\s?#]*$/u.test(routePath)
  ) {
    return false;
  }
  const apiName = `${pascalCaseStem(stem)}Api`;
  if (
    propertyKey === 'readiness' &&
    (method !== 'GET' || routePath !== `/${stem}/readiness`)
  )
    return false;
  return (
    operationId === `${apiName}:${routePath}` ||
    operationPaths[operationId] === routePath ||
    endpoints.some(
      endpoint =>
        endpoint.name === propertyKey &&
        endpoint.method === method &&
        endpoint.routePath === routePath &&
        (operationId === `${apiName}:${endpoint.group}:${propertyKey}` ||
          (propertyKey === 'readiness' &&
            operationId === `${apiName}:${camelCaseStem(stem)}:readiness`)),
    )
  );
};

const operationMapIsConnected = (
  declaration: VariableDeclaration | undefined,
  stem: string,
  operationPaths: Readonly<Record<string, string>>,
  endpoints: readonly ReachableEndpoint[],
  requireReadiness = true,
): boolean => {
  const map = objectLiteral(declaration?.init);
  const properties =
    map === undefined ? undefined : propertyAssignments(map.properties);
  return (
    properties !== undefined &&
    (!requireReadiness || properties.has('readiness')) &&
    [...properties].every(([key, property]) =>
      operationContextIsConstructed(
        property,
        stem,
        key,
        operationPaths,
        endpoints,
      ),
    )
  );
};

const constAssertionObject = (
  declaration: VariableDeclaration | undefined,
): ObjectLiteralExpression | undefined => {
  const initializer = declaration?.init;
  if (
    initializer == null ||
    !t.isTSAsExpression(initializer) ||
    !t.isTSTypeReference(initializer.typeAnnotation) ||
    !t.isIdentifier(initializer.typeAnnotation.typeName, { name: 'const' })
  ) {
    return undefined;
  }
  return objectLiteral(initializer.expression);
};

const metadataIsExact = (
  declaration: VariableDeclaration | undefined,
  expectation: MicroVerticalApiBaselineExpectation,
  endpoints: readonly ReachableEndpoint[],
): boolean => {
  const object = constAssertionObject(declaration);
  const fields =
    object === undefined ? undefined : propertyAssignments(object.properties);
  const expectedFields = [
    ['apiPrefix', expectation.apiPrefix],
    ['basePath', expectation.basePath],
    ['ownerId', expectation.ownerId],
    ['readinessPath', expectation.readinessPath],
  ] as const;
  if (
    fields == null ||
    !expectedFields.every(
      ([field, value]) => stringLiteral(fields.get(field)?.value) === value,
    )
  )
    return false;
  const common = new Set<string>(expectedFields.map(([field]) => field));
  return [...fields].every(([field, property]) => {
    if (common.has(field)) return true;
    const value = stringLiteral(property.value);
    if (value === undefined) return false;
    const explicit = expectation.additionalPaths[field];
    if (explicit !== undefined) return value === explicit;
    if (
      !value.startsWith(`${expectation.apiPrefix}/`) ||
      /[\s?#]/u.test(value) ||
      value.split('/').some(segment => segment === '.' || segment === '..')
    )
      return false;
    return endpoints.some(endpoint => {
      const route = `${expectation.apiPrefix}${endpoint.routePath}`;
      return route === value || route.startsWith(`${value}/`);
    });
  });
};

const markerSchemaIsShared = (
  sourceFile: SourceFile,
  declaration: VariableDeclaration | undefined,
): boolean => {
  const schema = sharedSchemaObject(
    declaration,
    'MicroVerticalBuildMarkerSchema',
    [
      'build',
      'buildMarker',
      'deployProfile',
      'packageName',
      'sourceRevision',
      'surface',
      'version',
    ],
  );
  if (schema === undefined || schema.identity) {
    return schema?.identity === true;
  }
  const brandedField = (property: PropertyAssignment, brand: string): boolean =>
    identifierName(property.value) === `${brand}Schema` &&
    brandedStringSchemaIsExact(localConst(sourceFile, `${brand}Schema`), brand);
  const validators = new Map<string, (property: PropertyAssignment) => boolean>(
    [
      ['appId', property => brandedField(property, 'AppId')],
      ['unitId', property => brandedField(property, 'UnitId')],
      [
        'kind',
        property =>
          stringLiteral(
            exactCall(property.value, ['Schema', 'Literal'], 1)?.arguments[0],
          ) === 'microvertical-delivery-unit',
      ],
      [
        'schemaVersion',
        property =>
          numericLiteral(
            exactCall(property.value, ['Schema', 'Literal'], 1)?.arguments[0],
          ) === 1,
      ],
    ],
  );
  return [...schema.assignments].every(
    ([field, property]) => validators.get(field)?.(property) === true,
  );
};

const readinessSchemaIsShared = (
  declaration: VariableDeclaration | undefined,
  markerSchemaName: string,
  ownerMarkerIsIdentity: boolean,
): boolean => {
  const schema = sharedSchemaObject(
    declaration,
    'MicroVerticalReadinessSchema',
    ['checks', 'status', 'versionSkew'],
  );
  return (
    schema !== undefined &&
    ((schema.identity && ownerMarkerIsIdentity) ||
      (schema.assignments.size === 1 &&
        identifierName(schema.assignments.get('marker')?.value) ===
          markerSchemaName))
  );
};

const declarationIsIdentifier = (
  declaration: VariableDeclaration | undefined,
  identifier: string,
): boolean =>
  declaration?.init != null &&
  identifierName(unwrapExpression(declaration.init)) === identifier;

const validateParsedContract = (
  graph: ContractGraph,
  stem: string,
  expectation: MicroVerticalApiBaselineExpectation,
): string | undefined => {
  const sourceFile = graph.root.file;
  const exportStem = camelCaseStem(stem);
  const foundationName = `${exportStem}FoundationApi`;
  const markerSchemaName = `${exportStem}MarkerSchema`;
  const readinessSchemaName = `${exportStem}ReadinessSchema`;
  const markerDeclaration = exportedConst(sourceFile, markerSchemaName);
  const readinessDeclaration = exportedConst(sourceFile, readinessSchemaName);
  const canonicalReadiness = readinessDeclaration !== undefined;
  if (
    !importsExactBindings(sourceFile, expectation.effectClientPackage, [
      'HttpApi',
      'HttpApiEndpoint',
      'HttpApiGroup',
      ...(canonicalReadiness ? ['Schema'] : []),
    ])
  ) {
    return 'MicroVertical root contract must import exact Effect API primitives from the framework client package';
  }
  if (
    canonicalReadiness &&
    !importsSharedBaselinePrimitives(sourceFile, expectation.baselinePackage)
  ) {
    return 'MicroVertical root contract must import exact baseline primitives from the framework baseline package';
  }
  if (
    canonicalReadiness &&
    !markerSchemaIsShared(sourceFile, markerDeclaration)
  ) {
    return 'MicroVertical root contract must consume the shared build marker schema without overriding shared fields';
  }
  if (
    canonicalReadiness &&
    !readinessSchemaIsShared(
      readinessDeclaration,
      markerSchemaName,
      declarationIsIdentifier(
        markerDeclaration,
        'MicroVerticalBuildMarkerSchema',
      ),
    )
  ) {
    return 'MicroVertical readiness schema must consume the shared readiness schema without overriding shared fields';
  }
  const foundation = foundationGroup(
    graph,
    exportedConst(sourceFile, foundationName),
    stem,
    canonicalReadiness ? readinessSchemaName : undefined,
  );
  if (foundation === undefined) {
    return 'MicroVertical readiness foundation API must directly compose its exact readiness endpoint and foundation identity';
  }
  if (
    !canonicalReadiness &&
    !hostHealthSchemaIsExact(graph, foundation.success)
  )
    return 'MicroVertical host health must use a concrete owner-local native schema containing the exact shared build marker';
  if (
    !rootComposesFoundation(
      graph,
      exportedConst(sourceFile, `${exportStem}Api`),
      stem,
      foundationName,
      foundation.group,
    )
  ) {
    return 'MicroVertical root API must explicitly compose its readiness foundation API';
  }
  const endpoints = reachableEndpoints(
    graph,
    exportedConst(sourceFile, `${exportStem}Api`),
    expectation.effectClientPackage,
  );
  if (endpoints == null)
    return 'MicroVertical root API must compose bounded native endpoint declarations without ambiguous identities';
  const operations = exportedConst(
    sourceFile,
    `${exportStem}OperationContexts`,
  );
  if (
    !canonicalReadiness &&
    (objectLiteral(operations?.init)?.properties.length ?? 0) > 0 &&
    !importsExactBindings(sourceFile, expectation.baselinePackage, [
      'createMicroVerticalOperationContext',
    ])
  )
    return 'MicroVertical operation map must import the shared context constructor';
  if (
    !operationMapIsConnected(
      operations,
      stem,
      expectation.operationPaths ?? {},
      endpoints,
      canonicalReadiness || endpoints.length !== 1,
    )
  ) {
    return 'MicroVertical operation map must construct every operation with the shared context constructor';
  }
  if (
    !metadataIsExact(
      exportedConst(sourceFile, `${exportStem}ApiContract`),
      expectation,
      endpoints,
    )
  ) {
    return 'MicroVertical root contract must keep exact owner and API path metadata without forbidden fields';
  }
  return undefined;
};

export interface MicroVerticalApiBaselineExpectation {
  /** Optional override for operation IDs outside reachable endpoint naming conventions. */
  readonly operationPaths?: Readonly<Record<string, string>>;
  readonly additionalPaths: Readonly<Record<string, string>>;
  readonly apiPrefix: string;
  readonly basePath: string;
  readonly effectClientPackage: string;
  readonly ownerId: string;
  readonly readinessPath: string;
  readonly baselinePackage: '@modern-js/bff-effect/microvertical-api';
  readonly baselinePackageDirectory: string;
}

export interface MicroVerticalTopologyEntry {
  readonly api?: { readonly readiness?: { readonly endpoint?: string } };
  readonly id: string;
  readonly path?: string;
}

export const configuredMicroVerticalApiStem = (
  verticalPath: string,
  verticals: readonly MicroVerticalTopologyEntry[],
): string | undefined => {
  const topologyVertical = verticals.find(
    vertical => (vertical.path ?? `verticals/${vertical.id}`) === verticalPath,
  );
  const endpoint = topologyVertical?.api?.readiness?.endpoint;
  return endpoint?.match(/^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/readiness$/u)?.[1];
};

export const microVerticalApiBaselineViolation = (
  stem: string,
  filePath: string,
  expectation: MicroVerticalApiBaselineExpectation,
): string | undefined => {
  try {
    const modules = createModuleGraph();
    const graph: ContractGraph = { ...modules, root: modules.module(filePath) };
    // The contract's exports are validated from their initializers.
    const [mutation] = graph.root.mutations;
    if (mutation != null)
      return `MicroVertical root contract must be valid TypeScript syntax (contract bindings must be immutable at ${mutation.start})`;
    let identityMismatch: string | undefined;
    if (
      !baselinePublicIdentityIsExact(filePath, expectation, message => {
        identityMismatch = message;
      })
    )
      return `MicroVertical baseline imports must resolve the exact framework owner public export and schema identity${identityMismatch !== undefined && identityMismatch !== '' ? ` (${identityMismatch})` : ''}`;
    return validateParsedContract(graph, stem, expectation);
  } catch (error) {
    if (error instanceof SourceSyntaxError)
      return `MicroVertical root contract must be valid TypeScript syntax (${error.message})`;
    throw error;
  }
};
