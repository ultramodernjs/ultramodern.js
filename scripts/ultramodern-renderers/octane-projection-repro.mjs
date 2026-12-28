import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isSupportedHostedJob } from './hosted-job.mjs';
import { captureResolvedOctaneCompilerInputs } from './octane-compiler-inputs.mjs';

/**
 * @typedef {{
 *   code:number,
 *   text:string,
 *   fileName?:string|undefined,
 *   category?:number,
 *   pos?:number,
 *   end?:number,
 *   relatedInformation?:readonly Diagnostic[]
 * }} Diagnostic
 * @typedef {{
 *   configFilePath?:string,
 *   strict?:boolean,
 *   noCheck?:boolean,
 *   module?:number,
 *   moduleResolution?:number,
 *   skipLibCheck?:boolean,
 *   skipDefaultLibCheck?:boolean,
 *   noEmit?:boolean
 * }} Options
 * @typedef {{text:string|undefined}} Source
 * @typedef {Record<Phase,(files?:string[])=>readonly Diagnostic[]> & {
 *   getSourceFileNames():readonly string[],
 *   getSourceFile(file:string):Source|undefined,
 *   getCompilerOptions():Options,
 *   getConfigFileNames?():readonly string[],
 *   getConfigSourceFile?(file:string):Source|undefined
 * }} CompilerProgram
 * @typedef {{
 *   currentDirectory?:string,
 *   parsedCommandLine:{fileNames:readonly string[],projectReferences?:readonly {path:string}[],errors?:readonly Diagnostic[]}
 * }} Metadata
 * @typedef {Metadata & {program:CompilerProgram}} Project
 * @typedef {{
 *   getConfiguredProject(file:string):Project|undefined,
 *   getProjects?():readonly Metadata[]
 * }} Snapshot
 * @typedef {{
 *   close():void,
 *   createSourceFileFromFile(file:string):{sourceFile:{text:string},dispose():void},
 *   createSnapshot(options:{openProjects:string[]}):Snapshot
 * }} Owner
 * @typedef {{files:Record<string,string>}} Layer
 * @typedef {{
 *   fileSystem:Layer,
 *   createPrograms:[{rootFiles:string[],compilerOptions:Options,options:{configFileParsingDiagnostics:readonly Diagnostic[]}}]
 * }} Request
 * @typedef {{
 *   close():void,
 *   createSnapshot(options:Request):{operation:{createdPrograms:readonly (CompilerProgram & {id:string})[]},getProject(id:string):Project|undefined}
 * }} Compiler
 * @typedef {{
 *   cwd:string,
 *   tsserverPath:string,
 *   fs:{readFile:(file:string)=>symbol|undefined,fileExists:symbol,directoryExists:symbol,getAccessibleEntries:symbol,realpath:symbol,stat:symbol,writeFile:symbol,removeFile:symbol}
 * }} OwnerOptions
 * @typedef {'getConfigFileParsingDiagnostics'|'getProgramDiagnostics'|'getGlobalDiagnostics'|'getSyntacticDiagnostics'|'getBindDiagnostics'|'getSemanticDiagnostics'} Phase
 * @typedef {Partial<Record<Phase, readonly Diagnostic[]>>} Raw
 * @typedef {{fileName:string,code:2536,text:string}} Target
 * @typedef {{name?:string,message:string}} Failure
 * @typedef {{path:string,content:string}} Config
 * @typedef {ReturnType<typeof graphOf>} Frozen
 * @typedef {ReturnType<typeof liveGraphOf>} Visible
 * @typedef {{compiler:{path:string,sha256:string}}} Inputs
 * @typedef {{
 *   files:string[],
 *   diagnostics:readonly {code:number|string,text:string}[],
 *   compilerVersion?:string
 * }} Checked
 * @typedef {{
 *   API:new(options:OwnerOptions)=>Compiler,
 *   serverFS:{useOS:symbol,noop:symbol},
 *   createFileSystemLayer:(entries:[string,string][])=>Layer,
 *   inputs:Inputs
 * }} ReplayLoad
 * @typedef {{
 *   API:{prototype:Owner},
 *   checkOctaneProject:(options:{project:string,cwd:string})=>Checked,
 *   inputs?:Inputs
 * }} WrapperLoad
 * @typedef {ReplayLoad & WrapperLoad} Load
 * @typedef {{
 *   status:'captured'|'error'|'incomplete'|'no-raw-semantic-failure',
 *   rawDiagnosticsByPhase:Raw,
 *   openProjects?:string[],
 *   graph?:Frozen|Visible,
 *   error?:Failure
 * }} Capture
 * @typedef {{
 *   status:'not-run'|'checked'|'graph-matched'|'graph-mismatch'|'capture-only'|'error',
 *   rawDiagnosticsByPhase?:Raw,
 *   proofGap?:string,
 *   graphIdentity?:string,
 *   expectedGraphIdentity?:string,
 *   roots?:string[],
 *   compilerOptions?:Frozen['compilerOptions'],
 *   sourceOrder?:string[],
 *   error?:Failure,
 *   closeError?:Failure|undefined
 * }} Replay
 * @typedef {{
 *   phase:string,
 *   rawDiagnosticsByPhase:Raw,
 *   error?:Failure,
 *   closeError?:Failure|undefined,
 *   graphIdentity?:string
 * }} Run
 * @typedef {Run & {
 *   order:string,
 *   status:'error'|'captured'|'graph-matched'|'graph-mismatch',
 *   fileOrderHash?:string,
 *   fileOrder?:string[],
 *   sourceOrderHash?:string,
 *   orderedAttempted?:boolean,
 *   orderedSemanticDiagnostics?:readonly Diagnostic[],
 *   targetPairPresent?:boolean,
 *   errorPhase?:string,
 *   wrapper?:Checked & {status:'checked'},
 *   visibleInputs?:Visible|undefined,
 *   captureStatus?:Capture['status'],
 *   captureError?:Failure|undefined,
 *   loadedProjects?:{currentDirectory?:string|undefined,roots:readonly string[],projectReferences:Frozen['projectReferences']}[]
 * }} Arm
 * @typedef {{
 *   status:'inconclusive'|'target-pair-order-dependent'|'no-target-pair-difference',
 *   arms:Arm[],
 *   proofGap:string
 * }} Comparison
 * @typedef {{
 *   schemaVersion:1,
 *   status:'inconclusive'|'live-target-pair-order-dependent'|'no-target-pair-difference',
 *   inputs:Inputs|undefined,
 *   arms:Arm[],
 *   closure:{status:'incomplete',scope:string,reason:string},
 *   proofGaps:string[],
 *   reason?:string,
 *   targets?:Target[]
 * }} LiveComparison
 * @typedef {Run & {
 *   kind:'removal'|'confirmation',
 *   roots:string[],
 *   rootCount:number,
 *   rootHash:string,
 *   status:'inconclusive'|'reproducing'|'nonreproducing',
 *   sourceOrder?:string[],
 *   sourceCount?:number,
 *   sourceOrderHash?:string
 * }} Attempt
 * @typedef {{
 *   status:'skipped'|'not-reduced'|'inconclusive'|'reduced-witness',
 *   maxTrials:number,
 *   attempts:Attempt[],
 *   reason?:string,
 *   targets?:Target[],
 *   baselineGraphIdentity?:string,
 *   proofGap?:string,
 *   stopReason?:'trial-budget'|'trial-error'|'unconfirmed-candidate'|'single-root'|'scheduled-removals-exhausted',
 *   witness?:{roots:string[],rootCount:number,graphIdentity:string,confirmationAttempt:number}
 * }} Reduction
 * @typedef {{
 *   schemaVersion:1,
 *   wrapper:{status:'not-run'}|{status:'error',error:Failure}|(Checked & {status:'checked'}),
 *   captures:Capture[],
 *   replay:Replay,
 *   rootReduction:Reduction,
 *   proofGaps:string[],
 *   captureError?:Failure|undefined,
 *   closeError?:Failure|undefined,
 *   captureOrigin?:'original-public-cli',
 *   original?:{status:'observing'|'closed',exitCode?:number},
 *   command?:{pid:number,ppid:number,executable:string,argv:string[],cwd:string,installedBin:string,appRoot:string},
 *   inputs?:Inputs,
 *   traversalComparison?:Comparison
 * }} Projection
 */

/** @type {Phase[]} */
const phases = [
  'getConfigFileParsingDiagnostics',
  'getProgramDiagnostics',
  'getGlobalDiagnostics',
  'getSyntacticDiagnostics',
  'getBindDiagnostics',
  'getSemanticDiagnostics',
];
const maxFiles = 4096;
const maxBytes = 32 * 1024 * 1024;
const maxRootTrials = 12;
/** @param {unknown} value */
const hash = value =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** @template T @param {T} value @returns {T} */
const copy = value => JSON.parse(JSON.stringify(value));
/** @param {unknown} error */
const errorInfo = error => ({
  name:
    error !== null &&
    typeof error === 'object' &&
    'name' in error &&
    typeof error.name === 'string'
      ? error.name
      : 'Error',
  message:
    error !== null &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : String(error),
});

// Bind the search to the native baseline pair, not just any TS2536 result.
/** @param {readonly Diagnostic[]} diagnostics */
function routerTargets(diagnostics = []) {
  return diagnostics
    .filter(
      /** @param {Diagnostic} diagnostic @returns {diagnostic is Target} */
      diagnostic =>
        diagnostic.code === 2536 &&
        /\/@tanstack\/router-core\/dist\/esm\/link\.d\.ts$/u.test(
          diagnostic.fileName?.replaceAll('\\', '/') ?? '',
        ) &&
        typeof diagnostic.text === 'string' &&
        diagnostic.text.length > 0,
    )
    .map(
      /** @returns {Target} */ ({ fileName, code, text }) => ({
        fileName,
        code,
        text,
      }),
    );
}

/** @param {readonly Diagnostic[]} diagnostics @param {Target[]} targets */
function preservesTargets(diagnostics, targets) {
  const remaining = diagnostics.map(({ fileName, code, text }) =>
    hash({ fileName, code, text }),
  );
  return targets.every(target => {
    const index = remaining.indexOf(hash(target));
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

// Do not even ask a compiler to read credential-like inputs.
/** @param {string} file */
function allowed(file, config = false) {
  const parts = file.replaceAll('\\', '/').split('/');
  return (
    !parts.some(part => part.startsWith('.env') || part === '.npmrc') &&
    (config ? file.endsWith('.json') : /\.(?:[cm]?[jt]sx?|json)$/u.test(file))
  );
}

/** @param {Project} project @param {Config} config */
function graphOf(project, config) {
  const program = project.program;
  const sourceOrder = [...program.getSourceFileNames()];
  if (sourceOrder.length > maxFiles)
    throw new Error(`Source graph exceeds ${maxFiles} files`);
  const roots = [...project.parsedCommandLine.fileNames];
  if (roots.length > maxFiles)
    throw new Error(`Root graph exceeds ${maxFiles} files`);
  const compilerOptions = copy(program.getCompilerOptions());
  if (typeof config.content !== 'string')
    throw new Error('Effective config text unavailable');
  let bytes = Buffer.byteLength(config.content);
  if (bytes > maxBytes)
    throw new Error(`Effective config exceeds ${maxBytes} bytes`);
  const files = sourceOrder.map(file => {
    if (!allowed(file)) throw new Error(`Excluded source input: ${file}`);
    const content = program.getSourceFile(file)?.text;
    if (typeof content !== 'string')
      throw new Error(`Native source text unavailable: ${file}`);
    bytes += Buffer.byteLength(content);
    if (bytes > maxBytes)
      throw new Error(`Source graph exceeds ${maxBytes} bytes`);
    return {
      path: file,
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  });
  const identity = hash({ config, roots, compilerOptions, sourceOrder, files });
  return {
    identity,
    config,
    roots,
    compilerOptions,
    sourceOrder,
    files,
    bytes,
    projectReferences: copy(project.parsedCommandLine.projectReferences ?? []),
    configFileParsingDiagnostics: copy(project.parsedCommandLine.errors ?? []),
  };
}

// Only explicit fields naming the generated config are incidental. Source and
// config contents stay byte-significant, even when they mention that path.
/** @param {{bytes?:number,openProjects:string[],compilerOptions:Frozen['compilerOptions'],configs:Config[]}} graph @param {string} configFile */
function liveInputIdentity(graph, configFile) {
  const generated =
    /(?:^|[/\\])\.octane-typecheck-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.json$/iu;
  /** @param {string|undefined} value */
  const normalizeConfigPath = value =>
    generated.test(configFile) && value === configFile
      ? '<generated-octane-config>'
      : value;
  const { bytes, ...inputs } = graph;
  return hash({
    ...inputs,
    openProjects: graph.openProjects.map(normalizeConfigPath),
    compilerOptions: {
      ...graph.compilerOptions,
      configFilePath: normalizeConfigPath(graph.compilerOptions.configFilePath),
    },
    configs: graph.configs.map(file => ({
      ...file,
      path: normalizeConfigPath(file.path),
    })),
  });
}

/** @param {Project} project @param {readonly string[]} openProjects @param {string} configFile */
function liveGraphOf(project, openProjects, configFile) {
  const program = project.program;
  const sourceOrder = [...program.getSourceFileNames()];
  if (
    program.getConfigFileNames === undefined ||
    program.getConfigSourceFile === undefined
  )
    throw new Error('Snapshot config API unavailable');
  const configNames = [...program.getConfigFileNames()];
  if (!configNames.includes(configFile))
    throw new Error('Snapshot config closure omits the effective config');
  if (sourceOrder.length + configNames.length > maxFiles)
    throw new Error(`Visible source/config graph exceeds ${maxFiles} files`);
  let bytes = 0;
  /** @param {string} file @param {boolean} config */
  function read(file, config) {
    if (!allowed(file, config))
      throw new Error(
        `Excluded ${config ? 'config' : 'source'} input: ${file}`,
      );
    const content = (
      config ? program.getConfigSourceFile?.(file) : program.getSourceFile(file)
    )?.text;
    if (typeof content !== 'string')
      throw new Error(
        `Snapshot ${config ? 'config' : 'source'} text unavailable: ${file}`,
      );
    bytes += Buffer.byteLength(content);
    if (bytes > maxBytes)
      throw new Error(`Visible source/config graph exceeds ${maxBytes} bytes`);
    return {
      path: file,
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  }
  if (typeof project.currentDirectory !== 'string')
    throw new Error('Snapshot project currentDirectory unavailable');
  const graph = {
    currentDirectory: project.currentDirectory,
    openProjects: [...openProjects],
    roots: [...project.parsedCommandLine.fileNames],
    compilerOptions: copy(program.getCompilerOptions()),
    projectReferences: copy(project.parsedCommandLine.projectReferences ?? []),
    configFileParsingDiagnostics: copy(project.parsedCommandLine.errors ?? []),
    sourceOrder,
    files: sourceOrder.map(file => read(file, false)),
    configs: configNames.map(file => read(file, true)),
  };
  return { ...graph, bytes, identity: liveInputIdentity(graph, configFile) };
}

/** @param {Record<string,unknown>} load @returns {load is Record<string,unknown> & Load} */
function isCompilerLoad(load) {
  const { API, checkOctaneProject, createFileSystemLayer, serverFS, inputs } =
    load;
  return (
    typeof API === 'function' &&
    typeof checkOctaneProject === 'function' &&
    typeof createFileSystemLayer === 'function' &&
    typeof serverFS === 'object' &&
    serverFS !== null &&
    'useOS' in serverFS &&
    typeof serverFS.useOS === 'symbol' &&
    'noop' in serverFS &&
    typeof serverFS.noop === 'symbol' &&
    typeof inputs === 'object' &&
    inputs !== null &&
    'compiler' in inputs &&
    typeof inputs.compiler === 'object' &&
    inputs.compiler !== null &&
    'path' in inputs.compiler &&
    typeof inputs.compiler.path === 'string' &&
    'sha256' in inputs.compiler &&
    typeof inputs.compiler.sha256 === 'string'
  );
}

/** @param {string} appRoot @returns {Promise<Load>} */
async function installed(appRoot) {
  if (!isSupportedHostedJob(process.env))
    throw new Error('Octane projection reproduction is hosted-only');
  const inputs = await captureResolvedOctaneCompilerInputs(appRoot);
  const renderer = inputs.packages['@modern-js/renderer-octane'];
  const request = createRequire(renderer.manifest.path);
  const client = path.join(renderer.root, 'dist/esm-node/typecheck.mjs');
  /** @type {Record<string,unknown>} */
  const load = {
    inputs,
    ...(await import(pathToFileURL(client).href)),
    ...(await import(pathToFileURL(request.resolve('tsrs/sync')).href)),
    ...(await import(pathToFileURL(request.resolve('tsrs/fs')).href)),
  };
  if (!isCompilerLoad(load))
    throw new Error('Installed Octane compiler API unavailable');
  return load;
}

/** Shared raw observer: no extra diagnostics; freeze only at API close. */
/** @returns {Projection} */
export function octaneProjectionResult() {
  return {
    schemaVersion: 1,
    wrapper: { status: 'not-run' },
    captures: [],
    replay: { status: 'not-run' },
    rootReduction: {
      status: 'skipped',
      maxTrials: maxRootTrials,
      attempts: [],
      reason:
        'Requires a complete graph-matched replay reporting both RouterCore TS2536 diagnostics.',
    },
    proofGaps: [
      'This is a diagnostic retry, not the original failed compiler process.',
      'Source contents are frozen; host package metadata, symlinks and resolution history are not. Graph identity is not full compiler-state equivalence.',
      'Observing source text may perturb native request/cache history; this cannot establish an order-dependent root cause.',
    ],
  };
}

/** @param {WrapperLoad['API']} API @param {Projection} result @param {{failureOnly?:boolean,onClose?:()=>void,liveArm?:Arm}} [options] */
export function observeOctaneProjection(
  API,
  result,
  { failureOnly = false, onClose = () => {}, liveArm } = {},
) {
  const descriptor = Object.getOwnPropertyDescriptor(
    API.prototype,
    'createSnapshot',
  );
  if (descriptor?.get === undefined || descriptor.configurable !== true) {
    result.captureError = {
      message: 'Installed API lacks the supported createSnapshot getter',
    };
    return { dispose() {}, closeAll() {} };
  }
  /** @type {Array<()=>void>} */
  const restore = [];
  const originalDescriptor = descriptor;
  const getSnapshot = descriptor.get;
  /** @type {Array<()=>void>} */
  const close = [];
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const undo of [
      ...restore.reverse(),
      () =>
        Object.defineProperty(
          API.prototype,
          'createSnapshot',
          originalDescriptor,
        ),
    ]) {
      try {
        undo();
      } catch (error) {
        result.captureError = errorInfo(error);
      }
    }
  }
  /** @param {object} object @param {string} name @param {unknown} value */
  function hook(object, name, value) {
    const previous = Object.getOwnPropertyDescriptor(object, name);
    Object.defineProperty(object, name, {
      configurable: true,
      writable: true,
      value,
    });
    restore.push(() => {
      if (previous !== undefined) Object.defineProperty(object, name, previous);
      else if (!Reflect.deleteProperty(object, name))
        throw new Error(`Cannot restore ${name}`);
    });
  }
  try {
    Object.defineProperty(API.prototype, 'createSnapshot', {
      ...descriptor,
      /** @this {Owner} */
      get() {
        /** @type {Owner['createSnapshot']} */
        const create = getSnapshot.call(this);
        if (typeof create !== 'function')
          throw new Error('Snapshot creator unavailable');
        return (/** @type {{openProjects:string[]}} */ options) => {
          const snapshot = create(options);
          try {
            if (result.captures.length >= 1) {
              result.captureError = {
                message: 'More than one observed snapshot',
              };
              return snapshot;
            }
            // Renderer owns these APIs; this also closes one if observation fails.
            const originalClose = this.close;
            let closed = false;
            let freeze = () => {};
            const closeOnce = () => {
              if (closed) return;
              closed = true;
              try {
                freeze();
              } catch (error) {
                result.captureError = errorInfo(error);
              }
              try {
                originalClose.call(this);
              } catch (error) {
                result.closeError = errorInfo(error);
                throw error;
              } finally {
                dispose();
                try {
                  onClose();
                } catch (error) {
                  result.captureError = errorInfo(error);
                }
              }
            };
            hook(this, 'close', closeOnce);
            close.push(closeOnce);
            /** @type {Capture} */
            const capture = { status: 'error', rawDiagnosticsByPhase: {} };
            result.captures.push(capture);
            try {
              const [configFile] = options.openProjects ?? [];
              if (
                configFile === undefined ||
                configFile === '' ||
                !allowed(configFile, true)
              )
                throw new Error('Snapshot has no safe effective config');
              const project = snapshot.getConfiguredProject(configFile);
              if (project === undefined)
                throw new Error('Effective project did not load');
              capture.openProjects = [...options.openProjects];
              // Freeze after the wrapper's diagnostic requests, before close.
              // Source fetches must not precede its semantic check.
              freeze = () => {
                if (liveArm !== undefined) {
                  if (
                    !phases.every(phase =>
                      Array.isArray(capture.rawDiagnosticsByPhase[phase]),
                    ) ||
                    !Array.isArray(liveArm.orderedSemanticDiagnostics)
                  ) {
                    capture.status = 'incomplete';
                    capture.error = {
                      message:
                        'Live diagnostic pipeline incomplete; no text capture attempted',
                    };
                    return;
                  }
                  liveArm.phase = 'observe-visible-inputs';
                  try {
                    capture.graph = liveGraphOf(
                      project,
                      options.openProjects,
                      configFile,
                    );
                    if (
                      hash(capture.graph.sourceOrder) !==
                      liveArm.sourceOrderHash
                    )
                      throw new Error(
                        'Visible source order changed after ordered semantics',
                      );
                    capture.status = 'captured';
                    // Metadata only; never open reference projects or flatten
                    // their roots into the main program.
                    if (typeof snapshot.getProjects === 'function')
                      liveArm.loadedProjects = snapshot
                        .getProjects()
                        .map(item => ({
                          currentDirectory: item.currentDirectory,
                          roots: copy(item.parsedCommandLine.fileNames),
                          projectReferences: copy(
                            item.parsedCommandLine.projectReferences ?? [],
                          ),
                        }));
                  } catch (error) {
                    capture.status = 'incomplete';
                    capture.error = errorInfo(error);
                  }
                  return;
                }
                if (
                  failureOnly &&
                  capture.rawDiagnosticsByPhase.getSemanticDiagnostics?.some(
                    diagnostic => diagnostic.category === 1,
                  ) !== true
                ) {
                  capture.status = 'no-raw-semantic-failure';
                  return;
                }
                try {
                  // Read through this API's overlay, never the host config.
                  const lease = this.createSourceFileFromFile(configFile);
                  let config;
                  try {
                    config = {
                      path: configFile,
                      content: lease.sourceFile.text,
                    };
                  } finally {
                    lease.dispose();
                  }
                  capture.graph = graphOf(project, config);
                  capture.status = 'captured';
                } catch (error) {
                  capture.error = errorInfo(error);
                }
              };
              const realSemantic =
                liveArm !== undefined
                  ? project.program.getSemanticDiagnostics
                  : undefined;
              for (const phase of phases) {
                const method = project.program[phase];
                hook(
                  project.program,
                  phase,
                  (
                    /** @type {Parameters<CompilerProgram['getSemanticDiagnostics']>} */ ...args
                  ) => {
                    try {
                      if (liveArm !== undefined) liveArm.phase = phase;
                      if (
                        liveArm !== undefined &&
                        phase === 'getGlobalDiagnostics' &&
                        liveArm.orderedAttempted !== true
                      ) {
                        liveArm.orderedAttempted = true;
                        liveArm.phase = 'observe-source-file-list';
                        const files = [...project.program.getSourceFileNames()];
                        if (files.length > maxFiles)
                          throw new Error(
                            `Source list exceeds ${maxFiles} files`,
                          );
                        liveArm.sourceOrderHash = hash(files);
                        if (liveArm.order === 'reverse') files.reverse();
                        liveArm.fileOrder = [...files];
                        liveArm.fileOrderHash = hash(files);
                        liveArm.phase = 'ordered-semantics';
                        if (typeof realSemantic !== 'function')
                          throw new Error('Semantic diagnostics unavailable');
                        liveArm.orderedSemanticDiagnostics = copy(
                          realSemantic.call(project.program, files),
                        );
                        liveArm.phase = phase;
                      }
                      const diagnostics = method.apply(project.program, args);
                      try {
                        capture.rawDiagnosticsByPhase[phase] =
                          copy(diagnostics);
                      } catch (error) {
                        capture.error = errorInfo(error);
                      }
                      return diagnostics;
                    } catch (error) {
                      if (liveArm !== undefined)
                        liveArm.errorPhase = liveArm.phase;
                      throw error;
                    }
                  },
                );
              }
            } catch (error) {
              capture.error = errorInfo(error);
            }
          } catch (error) {
            result.captureError = errorInfo(error);
          }
          return snapshot;
        };
      },
    });
  } catch (error) {
    result.captureError = errorInfo(error);
    dispose();
  }
  return {
    dispose,
    closeAll() {
      for (const closeOnce of close) {
        try {
          closeOnce();
        } catch (error) {
          result.closeError = errorInfo(error);
        }
      }
      dispose();
    },
  };
}

/** Two live, reference-aware research runs, never acceptance or frozen replay. */
/** @param {string} appRoot @param {WrapperLoad} [load] */
export async function probeOctaneLiveTraversal(appRoot, load) {
  load ??= await installed(appRoot);
  /** @type {LiveComparison} */
  const comparison = {
    schemaVersion: 1,
    status: 'inconclusive',
    inputs: load.inputs,
    arms: [],
    closure: {
      status: 'incomplete',
      scope: 'observed-main-program-and-snapshot-configs',
      reason:
        'Full reference-program and resolver filesystem closure is not proven.',
    },
    proofGaps: [
      'Two fresh live wrapper research runs, not the original public CLI state, offline replay, a root fix, or acceptance.',
      'getSourceFileNames is observed BEFORE ordered semantics; even this early file-list observation may perturb native request/cache history.',
      'Visible main-program inputs and snapshot config/extends texts only. Full reference-program and resolver filesystem closure is not proven; matching identities are not hermeticity or compiler-state equality.',
      'Agreement of these two orders is inconclusive about nondeterminism; no retries, permutations or root reduction are performed by this experiment.',
    ],
  };
  for (const order of ['forward', 'reverse']) {
    /** @type {Arm} */
    const arm = {
      order,
      status: 'error',
      phase: 'install-observer',
      rawDiagnosticsByPhase: {},
    };
    comparison.arms.push(arm);
    const observed = octaneProjectionResult();
    const observer = observeOctaneProjection(load.API, observed, {
      liveArm: arm,
    });
    try {
      arm.phase = 'check-wrapper';
      arm.wrapper = {
        status: 'checked',
        ...copy(
          load.checkOctaneProject({ project: 'tsconfig.json', cwd: appRoot }),
        ),
      };
    } catch (error) {
      arm.error = errorInfo(error);
      arm.errorPhase ??= arm.phase;
    } finally {
      observer.closeAll();
    }
    const capture = observed.captures[0];
    arm.rawDiagnosticsByPhase = capture?.rawDiagnosticsByPhase ?? {};
    arm.visibleInputs =
      capture?.graph !== undefined && 'configs' in capture.graph
        ? capture.graph
        : undefined;
    arm.captureStatus = capture?.status ?? 'incomplete';
    arm.captureError = capture?.error ?? observed.captureError;
    arm.closeError = observed.closeError;
    if (
      arm.error === undefined &&
      arm.captureError === undefined &&
      arm.closeError === undefined &&
      arm.wrapper?.status === 'checked' &&
      capture?.status === 'captured' &&
      arm.orderedAttempted === true &&
      Array.isArray(arm.orderedSemanticDiagnostics) &&
      phases.every(phase => Array.isArray(arm.rawDiagnosticsByPhase[phase]))
    ) {
      arm.status = 'captured';
      arm.phase = 'complete';
    }
  }
  if (!comparison.arms.every(arm => arm.status === 'captured'))
    return comparison;
  const [forward, reverse] = comparison.arms;
  if (
    forward?.visibleInputs === undefined ||
    reverse?.visibleInputs === undefined
  )
    return comparison;
  if (forward.visibleInputs.identity !== reverse.visibleInputs.identity) {
    comparison.reason = 'visible-input-mismatch';
    return comparison;
  }
  const targets = [
    ...new Map(
      comparison.arms.flatMap(arm =>
        routerTargets(arm.orderedSemanticDiagnostics).map(target => [
          hash(target),
          target,
        ]),
      ),
    ).values(),
  ];
  comparison.targets = targets;
  if (targets.length !== 0 && targets.length !== 2) {
    comparison.reason = 'No unique observed RouterCore TS2536 target pair';
    return comparison;
  }
  for (const arm of comparison.arms)
    arm.targetPairPresent =
      targets.length === 2 &&
      arm.orderedSemanticDiagnostics !== undefined &&
      preservesTargets(arm.orderedSemanticDiagnostics, targets);
  comparison.status =
    forward.targetPairPresent !== reverse.targetPairPresent
      ? 'live-target-pair-order-dependent'
      : 'no-target-pair-difference';
  return comparison;
}

/** Explicit diagnostic retry/control, never original-process evidence. */
/** @param {string} appRoot @param {Load} [load] */
export async function probeOctaneProjection(appRoot, load) {
  load ??= await installed(appRoot);
  const result = { ...octaneProjectionResult(), inputs: load.inputs };
  const observer = observeOctaneProjection(load.API, result);
  try {
    result.wrapper = {
      status: 'checked',
      ...copy(
        load.checkOctaneProject({ project: 'tsconfig.json', cwd: appRoot }),
      ),
    };
  } catch (error) {
    result.wrapper = { status: 'error', error: errorInfo(error) };
  } finally {
    observer.closeAll();
  }
  return replayOctaneProjection(appRoot, load, result);
}

/** Replays a frozen capture, without re-running the renderer wrapper. */
/** @param {string} appRoot @param {ReplayLoad} load @param {Projection} result */
export function replayOctaneProjection(appRoot, load, result) {
  const { API, serverFS, createFileSystemLayer, inputs } = load;
  const capture = result.captures[0];
  const captured = capture?.graph;
  if (
    captured === undefined ||
    !('config' in captured) ||
    capture === undefined ||
    capture.status !== 'captured' ||
    capture.error !== undefined ||
    result.captureError !== undefined ||
    captured.projectReferences.length > 0
  ) {
    result.replay = {
      status: 'capture-only',
      proofGap:
        'Replay requires one complete snapshot without project references; reference/config closure is not captured.',
    };
    return result;
  }
  const graph = captured;
  // No source/config fallback, no emit/removal. Only package metadata may read
  // from the host. A mismatch below remains a mismatch, never a passing repro.
  function newReplayAPI() {
    return new API({
      cwd: appRoot,
      tsserverPath: inputs.compiler.path,
      fs: {
        readFile: file =>
          allowed(file, true) && path.basename(file) === 'package.json'
            ? serverFS.useOS
            : undefined,
        fileExists: serverFS.useOS,
        directoryExists: serverFS.useOS,
        getAccessibleEntries: serverFS.useOS,
        realpath: serverFS.useOS,
        stat: serverFS.useOS,
        writeFile: serverFS.noop,
        removeFile: serverFS.noop,
      },
    });
  }
  /** @param {Compiler} api @param {string[]} roots */
  function replaySnapshot(api, roots) {
    return api.createSnapshot({
      fileSystem: createFileSystemLayer([
        [graph.config.path, graph.config.content],
        ...graph.files.map(
          /** @returns {[string,string]} */ file => [file.path, file.content],
        ),
      ]),
      createPrograms: [
        {
          rootFiles: [...roots],
          compilerOptions: copy(graph.compilerOptions),
          options: {
            configFileParsingDiagnostics: copy(
              graph.configFileParsingDiagnostics,
            ),
          },
        },
      ],
    });
  }
  let api;
  try {
    api = newReplayAPI();
    const snapshot = replaySnapshot(api, graph.roots);
    const program = snapshot.operation.createdPrograms[0];
    if (program === undefined)
      throw new Error('Native replay returned no program');
    // Synthetic programs expose their project through the snapshot too.
    const project = snapshot.getProject(program.id);
    if (project === undefined)
      throw new Error('Native replay returned no project');
    /** @type {Raw} */
    const rawDiagnosticsByPhase = {};
    result.replay = { status: 'checked', rawDiagnosticsByPhase };
    for (const phase of phases)
      rawDiagnosticsByPhase[phase] = copy(program[phase]());
    const actual = graphOf(project, graph.config);
    const sameGraph = actual.identity === graph.identity;
    result.replay = {
      ...result.replay,
      status: sameGraph ? 'graph-matched' : 'graph-mismatch',
      graphIdentity: actual.identity,
      expectedGraphIdentity: graph.identity,
      roots: actual.roots,
      compilerOptions: actual.compilerOptions,
      sourceOrder: actual.sourceOrder,
    };
  } catch (error) {
    result.replay = {
      ...result.replay,
      status: 'error',
      error: errorInfo(error),
    };
  } finally {
    try {
      api?.close();
    } catch (error) {
      result.replay.closeError = errorInfo(error);
    }
  }
  const capturedTargets = routerTargets(
    capture.rawDiagnosticsByPhase.getSemanticDiagnostics,
  );
  if (
    result.captureOrigin === 'original-public-cli' &&
    result.original?.status === 'closed' &&
    result.replay.status === 'graph-matched' &&
    result.replay.closeError === undefined &&
    result.closeError === undefined &&
    capturedTargets.length === 2 &&
    new Set(capturedTargets.map(hash)).size === 2
  ) {
    /** @type {Comparison} */
    const comparison = {
      status: 'inconclusive',
      arms: [],
      proofGap:
        'Two fixed diagnostic visitation orders only; neither is a production fix or proof of the original schedule, specific cache defect, or full compiler-state equality.',
    };
    result.traversalComparison = comparison;
    for (const order of ['forward', 'reverse']) {
      const files = [...graph.sourceOrder];
      if (order === 'reverse') files.reverse();
      /** @type {Arm} */
      const arm = {
        order,
        fileOrderHash: hash(files),
        status: 'error',
        phase: 'create-api',
        rawDiagnosticsByPhase: {},
      };
      comparison.arms.push(arm);
      let native;
      try {
        native = newReplayAPI();
        arm.phase = 'create-snapshot';
        const snapshot = replaySnapshot(native, graph.roots);
        const program = snapshot.operation.createdPrograms[0];
        if (program === undefined)
          throw new Error('Ordered replay returned no program');
        const project = snapshot.getProject(program.id);
        if (project === undefined)
          throw new Error('Ordered replay returned no project');
        // getGlobalDiagnostics secretly runs semantics. It must not warm the
        // checker before the explicit, sequential file-array request.
        for (const phase of phases.filter(
          name =>
            name !== 'getGlobalDiagnostics' &&
            name !== 'getSemanticDiagnostics',
        )) {
          arm.phase = phase;
          arm.rawDiagnosticsByPhase[phase] = copy(program[phase]());
        }
        arm.phase = 'ordered-semantics';
        arm.orderedSemanticDiagnostics = copy(
          program.getSemanticDiagnostics(files),
        );
        arm.targetPairPresent = preservesTargets(
          arm.orderedSemanticDiagnostics,
          capturedTargets,
        );
        for (const phase of phases.filter(
          name =>
            name === 'getGlobalDiagnostics' ||
            name === 'getSemanticDiagnostics',
        )) {
          arm.phase = phase;
          arm.rawDiagnosticsByPhase[phase] = copy(program[phase]());
        }
        arm.phase = 'observe-graph';
        arm.graphIdentity = graphOf(project, graph.config).identity;
        arm.status =
          arm.graphIdentity === graph.identity
            ? 'graph-matched'
            : 'graph-mismatch';
        arm.phase = 'complete';
      } catch (error) {
        arm.error = errorInfo(error);
      } finally {
        try {
          native?.close();
        } catch (error) {
          arm.closeError = errorInfo(error);
          arm.status = 'error';
        }
      }
    }
    if (comparison.arms.every(arm => arm.status === 'graph-matched'))
      comparison.status =
        comparison.arms[0]?.targetPairPresent !==
        comparison.arms[1]?.targetPairPresent
          ? 'target-pair-order-dependent'
          : 'no-target-pair-difference';
  }
  // The hosted wrapper retry passed while the matching native replay failed.
  // Its absence of errors must not prevent reduction of that native witness.
  const targets = routerTargets(
    result.replay.rawDiagnosticsByPhase?.getSemanticDiagnostics,
  );
  if (
    result.replay.status !== 'graph-matched' ||
    result.replay.closeError !== undefined ||
    result.closeError !== undefined ||
    (result.captureOrigin === 'original-public-cli'
      ? result.original?.status !== 'closed'
      : result.wrapper.status !== 'checked') ||
    targets.length !== 2 ||
    new Set(targets.map(hash)).size !== 2 ||
    (capturedTargets.length > 0 && !preservesTargets(targets, capturedTargets))
  )
    return result;

  const reduction = result.rootReduction;
  delete reduction.reason;
  reduction.status = 'not-reduced';
  reduction.targets = targets;
  reduction.baselineGraphIdentity = graph.identity;
  reduction.proofGap =
    'Bounded root-removal observations only, not a fix, global minimum, deterministic root cause or compiler-state equivalence.';
  const frozenFiles = new Map(
    graph.files.map(file => [file.path, file.sha256]),
  );
  /** @param {string[]} roots @param {Attempt['kind']} kind */
  function trial(roots, kind) {
    /** @type {Attempt} */
    const attempt = {
      kind,
      roots: [...roots],
      rootCount: roots.length,
      rootHash: hash(roots),
      status: 'inconclusive',
      phase: 'create-api',
      rawDiagnosticsByPhase: {},
    };
    reduction.attempts.push(attempt);
    let native;
    try {
      native = newReplayAPI();
      attempt.phase = 'create-snapshot';
      const snapshot = replaySnapshot(native, roots);
      const program = snapshot.operation.createdPrograms[0];
      if (program === undefined)
        throw new Error('Native root trial returned no program');
      const project = snapshot.getProject(program.id);
      if (project === undefined)
        throw new Error('Native root trial returned no project');
      for (const phase of phases) {
        attempt.phase = phase;
        attempt.rawDiagnosticsByPhase[phase] = copy(program[phase]());
      }
      attempt.phase = 'observe-graph';
      const actual = graphOf(project, graph.config);
      attempt.sourceOrder = actual.sourceOrder;
      attempt.sourceCount = actual.sourceOrder.length;
      attempt.sourceOrderHash = hash(actual.sourceOrder);
      attempt.graphIdentity = actual.identity;
      if (
        hash(actual.roots) !== hash(roots) ||
        hash(actual.compilerOptions) !== hash(graph.compilerOptions) ||
        actual.projectReferences.length > 0 ||
        hash(actual.configFileParsingDiagnostics) !==
          hash(graph.configFileParsingDiagnostics) ||
        actual.files.some(file => frozenFiles.get(file.path) !== file.sha256)
      )
        throw new Error('Root trial escaped the frozen inputs/options closure');
      if (attempt.rawDiagnosticsByPhase.getSemanticDiagnostics === undefined)
        throw new Error('Missing root trial semantic diagnostics');
      attempt.status = preservesTargets(
        attempt.rawDiagnosticsByPhase.getSemanticDiagnostics,
        targets,
      )
        ? 'reproducing'
        : 'nonreproducing';
      attempt.phase = 'complete';
    } catch (error) {
      attempt.error = errorInfo(error);
    } finally {
      try {
        native?.close();
      } catch (error) {
        attempt.closeError = errorInfo(error);
        attempt.status = 'inconclusive';
      }
    }
    return attempt;
  }

  let roots = [...graph.roots];
  const attemptedRoots = new Set();
  // Coarse-to-fine contiguous removals; never reorder roots or tune options.
  for (
    let size = Math.ceil(roots.length / 2);
    size >= 1;
    size = Math.floor(size / 2)
  ) {
    for (let start = 0; start < roots.length; ) {
      if (roots.length <= 1) break;
      // Reserve a fresh confirmation for any candidate worth retaining.
      if (reduction.attempts.length + 2 > maxRootTrials) {
        reduction.stopReason = 'trial-budget';
        return result;
      }
      const candidate = roots.filter(
        (_, index) => index < start || index >= start + size,
      );
      const candidateHash = hash(candidate);
      if (candidate.length === 0 || attemptedRoots.has(candidateHash)) {
        start += size;
        continue;
      }
      attemptedRoots.add(candidateHash);
      const observed = trial(candidate, 'removal');
      if (observed.status === 'inconclusive') {
        reduction.status = 'inconclusive';
        reduction.stopReason = 'trial-error';
        return result;
      }
      if (observed.status === 'nonreproducing') {
        start += size;
        continue;
      }
      const confirmation = trial(candidate, 'confirmation');
      if (
        confirmation.status !== 'reproducing' ||
        confirmation.graphIdentity === undefined ||
        confirmation.graphIdentity !== observed.graphIdentity
      ) {
        reduction.status = 'inconclusive';
        reduction.stopReason = 'unconfirmed-candidate';
        return result;
      }
      roots = candidate;
      reduction.status = 'reduced-witness';
      reduction.witness = {
        roots: [...roots],
        rootCount: roots.length,
        graphIdentity: confirmation.graphIdentity,
        confirmationAttempt: reduction.attempts.length,
      };
      start = 0;
    }
  }
  reduction.stopReason =
    roots.length === 1 ? 'single-root' : 'scheduled-removals-exhausted';
  return result;
}
