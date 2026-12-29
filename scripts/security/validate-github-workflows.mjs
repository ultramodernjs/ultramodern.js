#!/usr/bin/env node
/**
 * Repo-wide GitHub workflow security gate.
 *
 * Every workflow (plus the template-workspace handlebars workflow) is checked
 * for:
 *   - actions pinned to a full 40-hex commit SHA (local `./` actions exempt)
 *   - a top-level `permissions:` block (least privilege by default)
 *   - no `pull_request_target` trigger
 *   - no privileged trigger (`pull_request_target` / `workflow_run`) combined
 *     with write permissions, secrets exposure, or checkout of untrusted refs
 *   - no npm token environment variables
 *   - no `${{ inputs.* }}` / `${{ github.event.inputs.* }}` interpolation
 *     inside `run:` blocks (shell-injection vector; route through `env:`)
 *   - no runtime skip-CI gate (`skipCI`, `steps.skip-ci`, `git diff
 *     origin/main`) and no trigger path filter that skips an edit of the
 *     workflow itself
 *   - in `.github/workflows/`, every `node <script>` run before the job's
 *     dependency install loads only Node builtins and tracked files through
 *     its eager import closure (the template workflow runs scripts of the
 *     generated workspace, which this repository cannot resolve)
 *
 * Sensitive workflows (publish/nightly/production-readiness/...) additionally
 * require persist-credentials: false, timeout-minutes, harden-runner egress
 * policy (audit or block), and the publish workflow must use OIDC trusted
 * publishing through the npm-publish environment.
 *
 * Intentional exceptions go into ALLOWLIST below with a written reason.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import { evaluateJobSchedule } from './github-job-condition.mjs';
import {
  findUnloadableImports,
  listTrackedFiles,
} from './static-import-closure.mjs';

/**
 * @typedef {Record<string, unknown> & {
 *   jobs?: unknown, on?: unknown, workflow_run?: unknown, branches?: unknown,
 *   steps?: unknown, needs?: unknown, uses?: unknown, if?: unknown, id?: unknown,
 *   run?: unknown, with?: unknown, env?: unknown, permissions?: unknown,
 *   ref?: unknown, include?: unknown, exclude?: unknown, shard?: unknown,
 *   name?: unknown, background?: unknown, concurrency?: unknown, defaults?: unknown,
 *   suite?: unknown, framework_suite?: unknown, runner?: unknown, platform?: unknown,
 *   outputs?: unknown, environment?: unknown, strategy?: unknown, workflow_dispatch?: unknown,
 *   inputs?: unknown, path?: unknown, repository?: unknown, group?: unknown,
 *   mode?: unknown, required?: unknown, type?: unknown, default?: unknown, options?: unknown,
 *   matrix?: unknown, actions?: unknown, contents?: unknown, version?: unknown
 * }} Mapping
 * @typedef {Mapping & {steps?: Mapping[]}} Job
 * @typedef {Mapping & {jobs?: Record<string, Job>}} Workflow
 * @typedef {Array<string | number>} ValuePath
 * @typedef {ReturnType<typeof sourceFinding>} Finding
 */
export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const workflowDirs = [
  '.github/workflows',
  'packages/toolkit/ultramodern-create/template-workspace/.github/workflows',
];

const sensitiveWorkflowPaths = new Set([
  '.github/workflows/native-renderer-artifacts.yml',
  '.github/workflows/support-artifacts.yml',
  '.github/workflows/publish-bleedingdev.yml',
  '.github/workflows/accept-bleedingdev-release.yml',
  '.github/workflows/ultramodern-nightly.yml',
  '.github/workflows/workflow-security.yml',
  '.github/workflows/superapp-certification.yml',
  'packages/toolkit/ultramodern-create/template-workspace/.github/workflows/ultramodern-workspace-gates.yml.handlebars',
]);

/**
 * Intentional, reviewed exceptions. Every entry MUST explain why the
 * exception is safe. `match` (optional) narrows the entry to error messages
 * containing that substring; without it the whole rule is waived for the
 * file.
 *
 * @type {Array<{ file: string, rule: string, match?: string, reason: string }>}
 */
export const ALLOWLIST = [
  {
    file: '.github/workflows/boundary-anti-patterns.yml',
    rule: 'pull-request-target',
    reason:
      'Trusted-base orchestration selects a hosted runner before executing an external fork head; workflow permissions remain contents: read.',
  },
  {
    file: '.github/workflows/boundary-anti-patterns.yml',
    rule: 'privileged-trigger-checkout-ref',
    match: 'github.event.pull_request.head.sha || github.sha',
    reason:
      'The read-only boundary job intentionally checks out the immutable fork head only after trusted-base runner selection.',
  },
];

const shaPattern = /^[a-f0-9]{40}$/;
const tractorBaselinePinPath =
  'scripts/ultramodern-publish/tractor-baseline-revision';

/**
 * @param {typeof ALLOWLIST} allowlist
 * @param {string} relativePath
 * @param {string} rule
 * @param {string} message
 */
function isAllowed(allowlist, relativePath, rule, message) {
  return allowlist.some(
    entry =>
      entry.file === relativePath &&
      entry.rule === rule &&
      (entry.match === undefined || message.includes(entry.match)),
  );
}

export function collectWorkflowFiles(rootDir = repoRoot) {
  const files = [];
  for (const workflowDir of workflowDirs) {
    const absoluteDir = path.join(rootDir, workflowDir);
    if (!fs.existsSync(absoluteDir)) {
      continue;
    }
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        /\.(?:ya?ml|ya?ml\.handlebars)$/u.test(entry.name)
      ) {
        files.push(path.posix.join(workflowDir, entry.name));
      }
    }
  }
  return files.sort();
}

/** @param {string} content */
export function collectUses(content) {
  const { value } = parseYaml(content);
  return value === undefined ? [] : collectActionUses(value);
}

const runInputPattern =
  /\$\{\{[^}]*\b(?:github\.event\.inputs|inputs)\s*\.[^}]*\}\}/;

const privilegedTriggerNames = ['pull_request_target', 'workflow_run'];
const exactWorkflowRunHeadShaRefPattern =
  /^\s*\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}\s*(?:#.*)?$/u;

/**
 * @template T
 * @param {T} value
 * @returns {value is T & Mapping}
 */
const isObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {unknown} value */
const mapping = value => (isObject(value) ? value : undefined);

/**
 * @template T
 * @param {T[]} values
 * @returns {values is [T]}
 */
const exactlyOne = values => values.length === 1 && Object.hasOwn(values, 0);

/** @param {Workflow} workflow */
const workflowDispatch = workflow =>
  mapping(mapping(workflow.on)?.workflow_dispatch);

/**
 * @param {[string, unknown]} entry
 * @returns {entry is [string, unknown[]]}
 */
const isMatrixAxis = entry =>
  !['include', 'exclude'].includes(entry[0]) && Array.isArray(entry[1]);

/** @param {string} value */
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** @param {string} content */
function parseYaml(content) {
  try {
    return { value: yaml.load(content) };
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error
          : new Error(String(error), { cause: error }),
    };
  }
}

/**
 * Validate the containers before traversing a job graph. Individual policy
 * checks still inspect the original YAML values, including unknown fields.
 * @param {Mapping} value
 * @returns {value is Workflow}
 */
function hasJobGraph(value) {
  if (value.jobs === undefined) return true;
  return (
    isObject(value.jobs) &&
    Object.values(value.jobs).every(
      job =>
        isObject(job) &&
        (job.steps === undefined ||
          (Array.isArray(job.steps) && job.steps.every(isObject))),
    )
  );
}

/** @param {string} content */
function parseWorkflow(content) {
  const parsed = parseYaml(content);
  if (!isObject(parsed.value)) {
    return {
      error: parsed.error ?? new Error('workflow root must be a mapping'),
    };
  }
  if (!hasJobGraph(parsed.value)) {
    return {
      error: new Error(
        'expected a jobs mapping with a list of mappings for each declared steps field',
      ),
    };
  }
  return { workflow: parsed.value };
}

/** @param {string} content */
const sourceLines = content => content.split('\n');

/**
 * @param {string} content
 * @param {RegExp} matcher
 */
const sourceFinding = (content, matcher, fallback = '') => {
  const lines = sourceLines(content);
  const index = lines.findIndex(line => matcher.test(line));
  return {
    line: index === -1 ? 1 : index + 1,
    text: (lines[index] ?? fallback).trim(),
  };
};

/**
 * @param {string} content
 * @param {unknown} value
 * @param {string} fallback
 */
const sourceFindingForValue = (content, value, fallback) => {
  const fragments = String(value)
    .split('\n')
    .map(fragment => fragment.trim())
    .filter(Boolean);
  const fragment = fragments.find(part => part.includes('${{')) ?? fragments[0];
  return sourceFinding(
    content,
    fragment !== undefined && fragment !== ''
      ? new RegExp(escapeRegExp(fragment), 'u')
      : new RegExp(escapeRegExp(fallback), 'u'),
    fallback,
  );
};

/**
 * @param {unknown} value
 * @param {(item: unknown, path: ValuePath) => void} visit
 * @param {ValuePath} [valuePath]
 */
function walkValues(value, visit, valuePath = []) {
  visit(value, valuePath);
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      walkValues(item, visit, [...valuePath, index]),
    );
  } else if (isObject(value)) {
    Object.entries(value).forEach(([key, item]) =>
      walkValues(item, visit, [...valuePath, key]),
    );
  }
}

/** @param {unknown} workflow */
const collectActionUses = workflow => {
  /** @type {Array<{ action: string, ref: string }>} */
  const uses = [];
  walkValues(workflow, (value, valuePath) => {
    if (valuePath.at(-1) !== 'uses' || typeof value !== 'string') {
      return;
    }
    const separator = value.lastIndexOf('@');
    if (separator <= 0 || separator === value.length - 1) {
      return;
    }
    uses.push({
      action: value.slice(0, separator).trim(),
      ref: value.slice(separator + 1).trim(),
    });
  });
  return uses;
};

/** @param {Mapping | null | undefined} job */
const normalizeNeeds = job =>
  typeof job?.needs === 'string'
    ? [job.needs]
    : Array.isArray(job?.needs)
      ? job.needs
      : [];

/** @param {Mapping} workflow */
const workflowSteps = workflow =>
  isObject(workflow.jobs)
    ? Object.entries(workflow.jobs).flatMap(([jobId, job]) =>
        isObject(job) && Array.isArray(job.steps)
          ? job.steps
              .filter(isObject)
              .map((step, stepIndex) => ({ job, jobId, step, stepIndex }))
          : [],
      )
    : [];

/**
 * @param {Mapping} step
 * @param {string} action
 */
const actionMatches = (step, action) =>
  typeof step.uses === 'string' &&
  step.uses.toLowerCase().startsWith(`${action.toLowerCase()}@`);

/** @param {string} command */
const stripShellComments = command => {
  let quote;
  let escaped = false;
  let result = '';

  for (let index = 0; index < command.length; index += 1) {
    const character = command.charAt(index);

    if (escaped) {
      result += character;
      escaped = false;
      continue;
    }

    if (character === '\\' && quote !== "'") {
      result += character;
      escaped = true;
      continue;
    }

    if (quote !== undefined) {
      result += character;
      if (character === quote) {
        quote = undefined;
      }
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      result += character;
      continue;
    }

    if (
      character === '#' &&
      (index === 0 || /[\s;|&()]/u.test(command.charAt(index - 1)))
    ) {
      while (index < command.length && command[index] !== '\n') {
        index += 1;
      }
      result += '\n';
      continue;
    }

    result += character;
  }

  return result;
};

/**
 * @param {Mapping} step
 * @param {string} value
 */
const runIncludes = (step, value) =>
  typeof step.run === 'string' && stripShellComments(step.run).includes(value);

/** @param {string} command */
const shellCommandWords = command => {
  /** @type {string[]} */
  let words = [];
  const commands = [words];
  let current = '';
  let escaped = false;
  let quote;
  let wordStarted = false;

  const pushWord = () => {
    if (!wordStarted) {
      return;
    }
    words.push(current);
    current = '';
    wordStarted = false;
  };

  const pushCommand = () => {
    pushWord();
    if (words.length > 0) {
      words = [];
      commands.push(words);
    }
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command.charAt(index);

    if (escaped) {
      if (character !== '\n') {
        current += character;
      }
      escaped = false;
      wordStarted = true;
      continue;
    }

    if (character === '\\' && quote !== "'") {
      escaped = true;
      wordStarted = true;
      continue;
    }

    if (quote !== undefined) {
      if (character === quote) {
        quote = undefined;
      } else {
        current += character;
      }
      wordStarted = true;
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      wordStarted = true;
      continue;
    }

    if (/\s/u.test(character)) {
      if (character === '\n') {
        pushCommand();
      } else {
        pushWord();
      }
      continue;
    }

    if (character === ';' || character === '&' || character === '|') {
      pushCommand();
      if (command[index + 1] === character) {
        index += 1;
      }
      continue;
    }

    current += character;
    wordStarted = true;
  }

  pushWord();
  return commands.filter(words => words.length > 0);
};

const nodeExecutablePattern = /(?:^|\/)node(?:\.exe)?$/u;
const receiptVerifierScript =
  'scripts/ultramodern-publish/run-release-acceptance.mjs';

/**
 * @param {string[]} words
 * @param {string} option
 */
const hasShellOption = (words, option) =>
  words.some(word => word === option || word.startsWith(`${option}=`));

/** @param {string} command */
const receiptVerificationCommands = command =>
  shellCommandWords(stripShellComments(command)).flatMap(words => {
    if (words[0] === undefined || !nodeExecutablePattern.test(words[0])) {
      return [];
    }
    const scriptIndex = words.indexOf(receiptVerifierScript, 1);
    if (scriptIndex === -1) {
      return [];
    }
    const argumentsAfterScript = words.slice(scriptIndex + 1);
    return hasShellOption(argumentsAfterScript, '--verify-receipt')
      ? [argumentsAfterScript]
      : [];
  });

/** @param {Workflow} workflow */
const hasDryRunPublishBranches = workflow => {
  const input = mapping(workflowDispatch(workflow)?.inputs)?.['dry_run'];
  const validation = workflow.jobs?.['validate-release'];
  const publication = workflow.jobs?.['publish'];
  return (
    isObject(input) &&
    isObject(validation) &&
    isObject(publication) &&
    typeof validation.if === 'string' &&
    validation.if.includes('inputs.dry_run == true') &&
    typeof publication.if === 'string' &&
    publication.if.includes('inputs.dry_run == false')
  );
};

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectReceiptRunIdentityErrors(workflow, relativePath) {
  return workflowSteps(workflow).flatMap(({ jobId, step }) => {
    const receiptCommands =
      typeof step.run === 'string' ? receiptVerificationCommands(step.run) : [];
    return receiptCommands.some(
      argumentsAfterScript =>
        !hasShellOption(argumentsAfterScript, '--run-identity'),
    )
      ? [
          `${relativePath} job ${jobId} receipt verification must pass an authenticated --run-identity`,
        ]
      : [];
  });
}

// Node options that load a module before the entrypoint.
const nodePreloadOptions = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
]);

// `node [options] <script>` invocations in a run block, parsed as shell
// words (quotes, continuations, `$(node ...)` also inside a quoted word).
/** @param {string} run */
const normalizeShellContinuations = run => run.replace(/\\\r?\n/gu, ' ');

// Ordinary Node commands load the first script; node --test loads every fixed
// script argument. Globs and separate option values are excluded.
/**
 * @param {string} run
 * @returns {Array<{ preloads: string[], script: string | undefined }>}
 */
const nodeInvocations = run =>
  shellCommandWords(normalizeShellContinuations(run)).flatMap(command => {
    const words = command.filter(word => word !== '');
    const substituted = words.flatMap(word =>
      word.startsWith('$(')
        ? []
        : [...word.matchAll(/\$\(([^()]*)\)/gu)].flatMap(match =>
            nodeInvocations(match[0].slice(2, -1)),
          ),
    );
    const nodeAt = words.findIndex(word => /^(?:\$\(|`)?node$/u.test(word));
    if (nodeAt === -1) {
      return substituted;
    }
    const args = words
      .slice(nodeAt + 1)
      .map(word => word.replace(/[)`]+$/u, ''));
    const preloads = args
      .map(arg => (arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg))
      .filter(option => nodePreloadOptions.has(option));
    const scriptArguments = args.filter(
      arg =>
        !arg.startsWith('-') &&
        !/[*?[]/u.test(arg) &&
        /\.(?:mjs|cjs|js)$/u.test(arg),
    );
    const scripts = args.includes('--test')
      ? scriptArguments
      : scriptArguments.slice(0, 1);
    return [
      ...substituted,
      ...(scripts.length > 0 ? scripts : [undefined]).map(script => ({
        preloads,
        script: script?.replace(/^\.\//u, ''),
      })),
    ];
  });

const dependencyInstallCommands = ['pnpm install', 'npm install', 'npm ci'];

// A command line ending in a single `&` runs in the background.
const backgroundCommandPattern = /(?:^|[^&])&\s*$/mu;
// A step that waits for a background process: `wait` or a `kill -0` poll.
const joinCommandPattern = /(?:^|[\s;&|(])(?:wait|kill\s+-0)(?:\s|$)/mu;

// npm options whose value is a separate word.
const npmValueOptions = new Set([
  '--prefix',
  '--registry',
  '--cache',
  '--tag',
  '-w',
  '--workspace',
]);

// `@scope/name@range` or `name@range` -> package name.
/** @param {string} spec */
const packageNameOf = spec =>
  spec.startsWith('@')
    ? spec.split('@').slice(0, 2).join('@')
    : spec.includes('@')
      ? spec.slice(0, spec.indexOf('@'))
      : spec;

// `@scope/name/sub` or `name/sub` -> package name.
/** @param {string} specifier */
const specifierPackage = specifier =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

// Package names of `npm install <pkg>...` in a run block. Naming packages
// installs only those (e.g. into a --prefix), not the workspace.
/** @param {string} run */
const scopedInstallPackages = run =>
  shellCommandWords(run).flatMap(words => {
    const npmAt = words.indexOf('npm');
    const verb = words[npmAt + 1];
    if (
      npmAt === -1 ||
      verb === undefined ||
      !['install', 'i', 'add'].includes(verb)
    ) {
      return [];
    }
    const names = [];
    for (let index = npmAt + 2; index < words.length; index += 1) {
      const word = words[index];
      if (word === undefined) continue;
      if (npmValueOptions.has(word)) {
        index += 1;
      } else if (word !== '' && !word.startsWith('-')) {
        names.push(packageNameOf(word));
      }
    }
    return names;
  });

// Run text that executes before an unconditional dependency install has
// finished, with the packages a scoped `npm install <pkg>` made available.
// A backgrounded install finishes at the first later step that joins it.
/**
 * @param {Mapping[]} steps
 * @param {string} defaultCwd
 */
const bareSteps = (steps, defaultCwd) => {
  /** @type {Array<{ available: Set<string>, cwd: string, run: string }>} */
  const result = [];
  /** @type {Set<string>} */
  const available = new Set();
  let installInFlight = false;
  for (const step of steps) {
    const run =
      typeof step.run === 'string' ? stripShellComments(step.run) : '';
    const cwd =
      typeof step['working-directory'] === 'string'
        ? step['working-directory']
        : defaultCwd;
    /** @param {string} text */
    const push = text =>
      result.push({ available: new Set(available), cwd, run: text });
    const join = installInFlight ? joinCommandPattern.exec(run) : null;
    if (join !== null) {
      // Commands before the join still run while the install is in flight.
      push(run.slice(0, join.index));
      break;
    }
    const installAt =
      step.if === undefined
        ? Math.min(
            ...dependencyInstallCommands.map(command => {
              const at = run.indexOf(command);
              return at === -1 ? Number.POSITIVE_INFINITY : at;
            }),
          )
        : Number.POSITIVE_INFINITY;
    if (installAt === Number.POSITIVE_INFINITY) {
      push(run);
      continue;
    }
    // Commands before the install in the same step still run bare.
    push(run.slice(0, installAt));
    const scoped = scopedInstallPackages(run.slice(installAt));
    if (scoped.length > 0) {
      for (const name of scoped) {
        available.add(name);
      }
      push(run.slice(installAt));
      continue;
    }
    if (!backgroundCommandPattern.test(run)) {
      break;
    }
    // Commands after a backgrounded install run while it is in flight.
    push(run.slice(installAt));
    installInFlight = true;
  }
  return result;
};

// Workspace path of this repository's checkout: the first actions/checkout
// of this repository, at its `with.path` (default: the workspace root).
/** @param {Mapping[]} steps */
const repositoryCheckoutPath = steps => {
  const checkout = steps.find(step => {
    const repository = mapping(step.with)?.repository;
    return (
      typeof step.uses === 'string' &&
      step.uses.startsWith('actions/checkout@') &&
      (repository === undefined ||
        String(repository).includes('github.repository'))
    );
  });
  const path = mapping(checkout?.with)?.path;
  return typeof path === 'string' ? path : '.';
};

/** @param {Workflow} workflow */
const bareJobRuns = workflow =>
  Object.entries(workflow.jobs ?? {}).map(([jobId, job]) => {
    const steps = job.steps ?? [];
    return {
      checkoutPath: repositoryCheckoutPath(steps),
      jobId,
      runs: bareSteps(
        steps,
        [job?.defaults, workflow.defaults]
          .map(
            defaults => mapping(mapping(defaults)?.run)?.['working-directory'],
          )
          .find(cwd => typeof cwd === 'string') ?? '.',
      ),
    };
  });

// Repository-relative path of a script run from a workspace-relative
// working directory, or undefined when it lies outside this checkout.
/**
 * @param {string} checkoutPath
 * @param {string} cwd
 * @param {string} script
 */
const repositoryScriptPath = (checkoutPath, cwd, script) => {
  const workspaceCwd =
    cwd.replace(/^\$\{\{\s*github\.workspace\s*\}\}\/?/u, '') || '.';
  if (workspaceCwd.includes('${{') || path.posix.isAbsolute(workspaceCwd)) {
    return undefined;
  }
  const relative = path.posix.relative(
    checkoutPath,
    path.posix.join(workspaceCwd, script),
  );
  return relative.startsWith('..') ? undefined : relative;
};

/**
 * A step that runs before an unconditional dependency install (`pnpm
 * install`, `npm install`, `npm ci`) has finished runs from a bare checkout,
 * so every eager import reachable from its `node <script>` entrypoints must be a
 * Node builtin or a tracked repository file. Otherwise the job fails with
 * ERR_MODULE_NOT_FOUND at run time, possibly after it already published.
 */
/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 * @param {{ rootDir?: string, trackedFiles?: ReturnType<typeof listTrackedFiles> }} options
 */
function collectBareJobImportErrors(workflow, relativePath, options) {
  const jobs = bareJobRuns(workflow);
  const invocations = jobs.flatMap(({ checkoutPath, jobId, runs }) =>
    runs.flatMap(({ available, cwd, run }) =>
      nodeInvocations(run).map(invocation => ({
        ...invocation,
        available,
        jobId,
        script:
          invocation.script === undefined
            ? undefined
            : repositoryScriptPath(checkoutPath, cwd, invocation.script),
      })),
    ),
  );
  const preloadErrors = invocations.flatMap(({ jobId, preloads }) =>
    preloads.map(
      option =>
        `${relativePath} job ${jobId} runs node ${option} before any dependency install; a preloaded module is not checked, so import it from the entrypoint instead`,
    ),
  );
  // Available packages only grow within a job, so the first invocation of a
  // script is its strictest state.
  const entrypoints = [];
  const seen = new Set();
  for (const { available, jobId, script } of invocations) {
    if (script !== undefined && !seen.has(`${jobId}\0${script}`)) {
      seen.add(`${jobId}\0${script}`);
      entrypoints.push({ available, entrypoint: script, jobId });
    }
  }
  if (entrypoints.length === 0) {
    return preloadErrors;
  }
  const rootDir = options.rootDir ?? repoRoot;
  const trackedFiles = options.trackedFiles ?? listTrackedFiles(rootDir);
  return preloadErrors.concat(
    entrypoints.flatMap(({ available, entrypoint, jobId }) =>
      findUnloadableImports(rootDir, entrypoint, trackedFiles)
        .filter(({ specifier }) => !available.has(specifierPackage(specifier)))
        .map(({ chain, specifier }) =>
          chain.length === 0
            ? `${relativePath} job ${jobId} runs ${entrypoint}, which is not a tracked file`
            : `${relativePath} job ${jobId} runs ${entrypoint} before any dependency install, but it statically loads ${specifier} via ${chain.join(' -> ')}; add a dependency install step before it or move the import into a function behind a dynamic import()`,
        ),
    ),
  );
}

/** @param {string} name */
const actionExpression = name => ['${{', name, '}}'].join(' ');

// Consumer: publish-bleedingdev.yml. A dry run records its own outcome; a
// live cohort ends once npm accepted every tarball and hands the published
// checks to accept-bleedingdev-release.yml through start-release-acceptance.
/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectPublishOutcomeErrors(workflow, relativePath) {
  if (
    relativePath !== bleedingdevPublishWorkflowPath &&
    !hasDryRunPublishBranches(workflow)
  ) {
    return [];
  }
  const errors = [];
  const outcomeJob = workflow.jobs?.['record-publish-outcome'];
  if (!isObject(outcomeJob)) {
    return [
      `${relativePath} the dry-run branch must converge on record-publish-outcome`,
    ];
  }
  const needs = new Set(normalizeNeeds(outcomeJob));
  for (const requiredJob of ['accept-release', 'validate-release', 'publish']) {
    if (!needs.has(requiredJob)) {
      errors.push(
        `${relativePath} record-publish-outcome must depend on ${requiredJob}`,
      );
    }
  }
  /** @type {string} */
  const condition = typeof outcomeJob.if === 'string' ? outcomeJob.if : '';
  for (const requiredCondition of [
    'always()',
    'inputs.dry_run == true',
    "needs.validate-release.result == 'success'",
    "needs.publish.result == 'skipped'",
  ]) {
    if (!condition.includes(requiredCondition)) {
      errors.push(
        `${relativePath} record-publish-outcome must record only a successful dry run`,
      );
      break;
    }
  }
  const steps = outcomeJob.steps ?? [];
  const createSteps = steps.filter(step =>
    runIncludes(step, 'publish-outcome.mjs create'),
  );
  const uploads = steps.filter(step =>
    actionMatches(step, 'actions/upload-artifact'),
  );
  if (!exactlyOne(createSteps)) {
    errors.push(
      `${relativePath} record-publish-outcome must create exactly one structured outcome`,
    );
  } else if (
    !runIncludes(createSteps[0], '--dry-run true') ||
    !runIncludes(createSteps[0], '--producer-run-identity') ||
    !runIncludes(createSteps[0], '--source-commit') ||
    !runIncludes(createSteps[0], '--version') ||
    !runIncludes(createSteps[0], '--run-id') ||
    !runIncludes(createSteps[0], '--run-attempt')
  ) {
    errors.push(
      `${relativePath} publish outcome must bind dry-run, source, version, producer, and workflow run identity`,
    );
  }
  const uploadPath = mapping(uploads[0]?.with)?.path;
  if (
    !exactlyOne(uploads) ||
    mapping(uploads[0].with)?.name !==
      actionExpression('steps.publish-outcome.outputs.artifact_name') ||
    typeof uploadPath !== 'string' ||
    !uploadPath
      .split('\n')
      .map(value => value.trim())
      .includes('.modern/bleedingdev-publish/publish-outcome.json')
  ) {
    errors.push(
      `${relativePath} record-publish-outcome must upload exactly one deterministically named outcome artifact`,
    );
  }
  if (
    mapping(outcomeJob.outputs)?.['artifact_name'] !==
    actionExpression('steps.publish-outcome.outputs.artifact_name')
  ) {
    errors.push(
      `${relativePath} record-publish-outcome must expose its exact artifact name`,
    );
  }
  return [
    ...errors,
    ...collectReleaseAcceptanceHandoffErrors(workflow, relativePath),
  ];
}

// The dispatch the dry run can never reach, pinned byte for byte: the
// repository, the trusted ref, the one workflow it may start and the attempts
// the follow-up authenticates.
const releaseAcceptanceDispatch =
  'gh workflow run accept-bleedingdev-release.yml --repo "$GITHUB_REPOSITORY" --ref main-ultramodern -f original_run_id="$GITHUB_RUN_ID" -f producer_run_attempt="$PRODUCER_RUN_ATTEMPT" -f publication_run_attempt="$PUBLICATION_RUN_ATTEMPT"';

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectReleaseAcceptanceHandoffErrors(workflow, relativePath) {
  const job = workflow.jobs?.['start-release-acceptance'];
  if (!isObject(job)) {
    return [
      `${relativePath} a live cohort must hand its published checks to accept-bleedingdev-release.yml through start-release-acceptance`,
    ];
  }
  const errors = [];
  if (
    !isObject(job.permissions) ||
    JSON.stringify(Object.entries(job.permissions)) !==
      JSON.stringify([['actions', 'write']])
  ) {
    errors.push(
      `${relativePath} start-release-acceptance must hold exactly actions: write and nothing else`,
    );
  }
  const steps = job.steps ?? [];
  const dispatches = steps.filter(step => runIncludes(step, 'gh workflow run'));
  const dispatchEnv = mapping(dispatches[0]?.env);
  const commands = dispatches.flatMap(step =>
    normalizeShellContinuations(stripShellComments(String(step.run)))
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('gh ')),
  );
  if (
    steps.some(step => step.uses !== undefined) ||
    !exactlyOne(dispatches) ||
    commands.length !== 1 ||
    commands[0] !== releaseAcceptanceDispatch ||
    dispatchEnv?.['GH_TOKEN'] !== actionExpression('github.token') ||
    dispatchEnv?.['PRODUCER_RUN_ATTEMPT'] !==
      actionExpression('needs.accept-release.outputs.producer_run_attempt') ||
    dispatchEnv?.['PUBLICATION_RUN_ATTEMPT'] !==
      actionExpression('needs.publish.outputs.publication_run_attempt')
  ) {
    errors.push(
      `${relativePath} start-release-acceptance must check out nothing and run only: ${releaseAcceptanceDispatch}`,
    );
  }
  const successful = {
    'accept-release': 'success',
    publish: 'success',
  };
  /** @param {boolean} dryRun */
  const context = dryRun => ({
    github: {
      actor: 'BleedingDev',
      ref: 'refs/heads/main-ultramodern',
      repository_owner: 'ultramodernjs',
      triggering_actor: 'BleedingDev',
    },
    inputs: { mode: 'cohort', dry_run: dryRun },
    vars: {},
  });
  /** @param {Record<string, unknown>} results */
  const schedules = (results, dryRun = false) =>
    evaluateJobSchedule({
      workflow,
      jobId: 'start-release-acceptance',
      results,
      context: context(dryRun),
    });
  if (
    !schedules(successful) ||
    schedules(successful, true) ||
    ['accept-release', 'publish'].some(need =>
      ['failure', 'cancelled', 'skipped'].some(result =>
        schedules({ ...successful, [need]: result }),
      ),
    )
  ) {
    errors.push(
      `${relativePath} start-release-acceptance must start exactly when a live cohort's publish job passed`,
    );
  }
  return errors;
}

// Consumer: accept-bleedingdev-release.yml — the published checks of one live
// cohort, its authenticated outcome and the only repository write.
const releaseAcceptanceWorkflowPath =
  '.github/workflows/accept-bleedingdev-release.yml';
const releaseAcceptanceJobs = Object.freeze({
  'verify-publication': [],
  'accept-published': ['verify-publication'],
  'tractor-downstream': ['verify-publication'],
  'record-outcome': [
    'verify-publication',
    'accept-published',
    'tractor-downstream',
  ],
  'release-record': ['verify-publication', 'record-outcome'],
});

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectReleaseAcceptanceErrors(workflow, relativePath) {
  if (relativePath !== releaseAcceptanceWorkflowPath) {
    return [];
  }
  const errors = [];
  const jobs = workflow.jobs ?? {};
  const triggers = isObject(workflow.on) ? Object.keys(workflow.on) : [];
  if (JSON.stringify(triggers) !== JSON.stringify(['workflow_dispatch'])) {
    errors.push(`${relativePath} must be started only by workflow_dispatch`);
  }
  if (
    mapping(workflow.concurrency)?.group !==
      `accept-bleedingdev-release-${actionExpression('inputs.original_run_id')}` ||
    mapping(workflow.concurrency)?.['cancel-in-progress'] !== false
  ) {
    errors.push(
      `${relativePath} must run once per publish run in its own concurrency group, never the live-publication lock, and never cancel`,
    );
  }
  if (
    workflow['run-name'] !==
    `Accept published release from run ${actionExpression('inputs.original_run_id')}`
  ) {
    errors.push(
      `${relativePath} run-name must name the original publish run; the next cohort's gate finds it by that name`,
    );
  }
  const actualJobs = Object.keys(jobs).sort();
  const expectedJobs = Object.keys(releaseAcceptanceJobs).sort();
  if (JSON.stringify(actualJobs) !== JSON.stringify(expectedJobs)) {
    errors.push(
      `${relativePath} job set must be exactly ${expectedJobs.join(', ')}`,
    );
  }
  for (const [jobId, required] of Object.entries(releaseAcceptanceJobs)) {
    const needs = normalizeNeeds(jobs[jobId]);
    if (
      required.some(need => !needs.includes(need)) ||
      (isObject(jobs[jobId]) &&
        'if' in jobs[jobId] &&
        jobId !== 'verify-publication')
    ) {
      errors.push(
        `${relativePath} job ${jobId} must need ${required.join(', ') || 'nothing'} and run only on their implicit success`,
      );
    }
  }
  const authorize = jobs['verify-publication']?.if;
  const owner = {
    actor: 'BleedingDev',
    ref: 'refs/heads/main-ultramodern',
    repository: 'ultramodernjs/ultramodern.js',
    repository_id: '1151231350',
    triggering_actor: 'BleedingDev',
  };
  /** @param {typeof owner} github */
  const runsFor = github => {
    try {
      return Boolean(
        evaluateJobSchedule({
          workflow,
          jobId: 'verify-publication',
          results: {},
          context: { github, inputs: {}, vars: {} },
        }),
      );
    } catch {
      return undefined;
    }
  };
  if (
    typeof authorize !== 'string' ||
    runsFor(owner) !== true ||
    runsFor({
      ...owner,
      actor: 'github-actions[bot]',
      triggering_actor: 'github-actions[bot]',
    }) !== true ||
    runsFor({ ...owner, actor: 'github-actions[bot]' }) !== true ||
    runsFor({ ...owner, actor: 'someone-else' }) === true ||
    runsFor({ ...owner, triggering_actor: 'someone-else' }) === true ||
    runsFor({ ...owner, ref: 'refs/heads/other' }) === true ||
    runsFor({ ...owner, repository: 'fork/ultramodern.js' }) === true ||
    runsFor({ ...owner, repository_id: '1' }) === true
  ) {
    errors.push(
      `${relativePath} verify-publication must run only in this repository on main-ultramodern for the owner or start-release-acceptance`,
    );
  }
  const verifySteps = jobs['verify-publication']?.steps ?? [];
  for (const command of ['authorize', 'verify-registry']) {
    if (
      verifySteps.filter(step =>
        runIncludes(step, `accept-published-release.mjs ${command}`),
      ).length !== 1
    ) {
      errors.push(
        `${relativePath} verify-publication must authenticate the original run and verify the registry cohort exactly once (${command})`,
      );
    }
  }
  if (
    jobs['tractor-downstream']?.uses !==
      './.github/workflows/ultramodern-tractor-downstream.yml' ||
    mapping(jobs['tractor-downstream']?.with)?.mode !== 'published' ||
    (isObject(jobs['tractor-downstream']?.with) &&
      'tractor_ref' in jobs['tractor-downstream'].with)
  ) {
    errors.push(
      `${relativePath} job tractor-downstream must call ultramodern-tractor-downstream.yml in published mode without a tractor_ref; the baseline lives in ${tractorBaselinePinPath}`,
    );
  }
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!isObject(job)) continue;
    for (const scope of elevatedPermissionScopes(job.permissions, [
      'actions',
      'contents',
      'id-token',
    ])) {
      if (!(jobId === 'release-record' && scope === 'contents')) {
        errors.push(
          `${relativePath} job ${jobId} must not grant ${scope}: write; only release-record writes contents`,
        );
      }
    }
  }
  for (const scope of elevatedPermissionScopes(workflow.permissions, [
    'actions',
    'contents',
    'id-token',
  ])) {
    errors.push(
      `${relativePath} must not grant ${scope}: write at the workflow level`,
    );
  }

  const recordJob = jobs['record-outcome'];
  const recordSteps = recordJob?.steps ?? [];
  const outcomeSteps = recordSteps.filter(step =>
    runIncludes(step, 'accept-published-release.mjs outcome'),
  );
  const outcomeUploads = recordSteps.filter(step =>
    actionMatches(step, 'actions/upload-artifact'),
  );
  const outcomePath = mapping(outcomeUploads[0]?.with)?.path;
  if (
    !exactlyOne(outcomeSteps) ||
    outcomeSteps[0].id !== 'outcome' ||
    !exactlyOne(outcomeUploads) ||
    mapping(outcomeUploads[0].with)?.name !==
      actionExpression('steps.outcome.outputs.artifact_name') ||
    typeof outcomePath !== 'string' ||
    !outcomePath
      .split('\n')
      .map(value => value.trim())
      .includes('.modern/bleedingdev-publish/publish-outcome.json') ||
    mapping(recordJob?.outputs)?.['artifact_name'] !==
      actionExpression('steps.outcome.outputs.artifact_name')
  ) {
    errors.push(
      `${relativePath} record-outcome must create exactly one authenticated outcome and upload it under its exact name`,
    );
  }

  const changeRecordJob = jobs['release-record'];
  const changeRecordPermissions = changeRecordJob?.permissions;
  if (
    !isObject(changeRecordPermissions) ||
    changeRecordPermissions.actions !== 'read' ||
    changeRecordPermissions.contents !== 'write' ||
    Object.keys(changeRecordPermissions).length !== 2
  ) {
    errors.push(
      `${relativePath} release-record must grant only actions: read and contents: write`,
    );
  }
  const changeRecordSteps = changeRecordJob?.steps ?? [];
  const outcomeDownloads = changeRecordSteps.filter(step =>
    actionMatches(step, 'actions/download-artifact'),
  );
  const downloadOptions = mapping(outcomeDownloads[0]?.with);
  if (
    outcomeDownloads.length !== 1 ||
    downloadOptions?.['github-token'] !== actionExpression('github.token') ||
    downloadOptions?.name !==
      actionExpression('needs.record-outcome.outputs.artifact_name') ||
    downloadOptions?.path !== '.modern/bleedingdev-publish' ||
    downloadOptions?.repository !== actionExpression('github.repository') ||
    downloadOptions?.['run-id'] !== actionExpression('github.run_id')
  ) {
    errors.push(
      `${relativePath} release-record must download the authenticated publish outcome artifact`,
    );
  }
  const generateChangeRecordSteps = changeRecordSteps.filter(step =>
    runIncludes(step, 'gen-cohort-change-record.mjs'),
  );
  if (
    !exactlyOne(generateChangeRecordSteps) ||
    generateChangeRecordSteps[0].id !== 'change-record' ||
    !runIncludes(
      generateChangeRecordSteps[0],
      '--manifest "$BLEEDINGDEV_RELEASE_MANIFEST"',
    ) ||
    !runIncludes(
      generateChangeRecordSteps[0],
      '--github-output "$GITHUB_OUTPUT"',
    ) ||
    runIncludes(generateChangeRecordSteps[0], '--version')
  ) {
    errors.push(
      `${relativePath} release-record must derive record identity from the verified release manifest`,
    );
  }
  return errors;
}

// GITHUB_TOKEN can start a workflow only through actions: write, and that
// run's actor is github-actions[bot], which accept-bleedingdev-release.yml
// admits. So exactly one job in the repository may hold it, and it only
// dispatches that workflow (collectReleaseAcceptanceHandoffErrors).
/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectActionsWriteErrors(workflow, relativePath) {
  const errors = [];
  if (elevatedPermissionScopes(workflow.permissions, ['actions']).length > 0) {
    errors.push(
      `${relativePath} must not grant actions: write at the workflow level; only ${bleedingdevPublishWorkflowPath} start-release-acceptance may`,
    );
  }
  for (const [jobId, job] of Object.entries(
    isObject(workflow.jobs) ? workflow.jobs : {},
  )) {
    if (
      isObject(job) &&
      elevatedPermissionScopes(job.permissions, ['actions']).length > 0 &&
      !(
        relativePath === bleedingdevPublishWorkflowPath &&
        jobId === 'start-release-acceptance'
      )
    ) {
      errors.push(
        `${relativePath} job ${jobId} must not grant actions: write; only ${bleedingdevPublishWorkflowPath} start-release-acceptance may`,
      );
    }
  }
  return errors;
}

// Structural fail-closed contract for the trusted-publishing release workflow,
// previously enforced by scripts/ultramodern-publish/validate-publish-security.mjs.
// Consumer: .github/workflows/publish-bleedingdev.yml.
const bleedingdevPublishWorkflowPath =
  '.github/workflows/publish-bleedingdev.yml';

// Consumer: publish-bleedingdev.yml — `publish` and `publish-sidecars` mint
// npm OIDC tokens (id-token: write), and `start-release-acceptance` starts the
// published checks (actions: write). No release job writes contents; the
// release record is written by accept-bleedingdev-release.yml.
/** @type {Readonly<Record<string, string[]>>} */
const bleedingdevElevatedPermissionJobs = Object.freeze({
  publish: ['id-token'],
  'publish-sidecars': ['id-token'],
  'start-release-acceptance': ['actions'],
});
const bleedingdevGuardedPermissionScopes = Object.freeze([
  'actions',
  'contents',
  'id-token',
]);

// Consumer: publish-bleedingdev.yml — the closed release job graph, so a new job
// cannot be smuggled between the acceptance, publish, outcome, and record gates.
const bleedingdevPublishJobs = Object.freeze([
  'accept-release',
  'integration',
  'prepare-release',
  'prepare-sidecars',
  'publish',
  'publish-sidecars',
  'publish-security',
  'qualify-source',
  'qualify-source-compute',
  'qualify-sidecars',
  'reconcile-sidecars',
  'record-publish-outcome',
  'rehearse-tractor',
  'select-integration-evidence',
  'start-release-acceptance',
  'validate-release',
]);

// Consumer: publish-bleedingdev.yml — the gates every expensive or
// authoritative job needs. Builds, tests and acceptance start only after the
// validated dispatch; nothing reaches npm, and no dry run is green, without
// the registry reconciliation and the Tractor rehearsal.
const bleedingdevRequiredNeeds = Object.freeze({
  'select-integration-evidence': ['publish-security'],
  integration: ['publish-security', 'select-integration-evidence'],
  'qualify-source-compute': ['publish-security'],
  'prepare-release': ['publish-security'],
  publish: [
    'publish-security',
    'select-integration-evidence',
    'integration',
    'qualify-source-compute',
    'qualify-source',
    'reconcile-sidecars',
    'accept-release',
    'rehearse-tractor',
    'publish-sidecars',
  ],
  'publish-sidecars': [
    'publish-security',
    'select-integration-evidence',
    'integration',
    'qualify-source-compute',
    'qualify-source',
    'reconcile-sidecars',
    'accept-release',
    'rehearse-tractor',
    'prepare-sidecars',
    'qualify-sidecars',
  ],
  'qualify-sidecars': ['publish-security', 'prepare-sidecars'],
  'reconcile-sidecars': ['prepare-release', 'publish-security'],
  'validate-release': [
    'qualify-source',
    'reconcile-sidecars',
    'rehearse-tractor',
  ],
  'start-release-acceptance': ['accept-release', 'publish'],
});

// Consumer: publish-bleedingdev.yml — @bleedingdev/* publishes latest-only.
const bleedingdevPublishTag = 'latest';

/**
 * @param {unknown} permissions
 * @param {readonly string[]} scopes
 */
const elevatedPermissionScopes = (permissions, scopes) =>
  permissionIsWrite(permissions)
    ? [...scopes]
    : isObject(permissions)
      ? scopes.filter(scope => permissionIsWrite(permissions[scope]))
      : [];

// A sidecar receipt authorizes only its exact third-party bundle. The shared
// OIDC job has skipped prerequisites in either mode, so its status checks must
// remain explicit instead of inheriting GitHub's implicit success().
const bleedingdevCohortJobs = Object.freeze([
  'select-integration-evidence',
  'integration',
  'qualify-source-compute',
  'qualify-source',
  'prepare-release',
  'reconcile-sidecars',
  'accept-release',
  'validate-release',
  'rehearse-tractor',
  'publish',
  'start-release-acceptance',
  'record-publish-outcome',
]);
const bleedingdevSidecarJobs = Object.freeze([
  'prepare-sidecars',
  'qualify-sidecars',
]);

// Consumer: publish-bleedingdev.yml — integration authorizes a receipt or a
// publication in exactly two ways: this run executed it and it passed, or it
// was skipped because select-integration-evidence succeeded and proved a pull
// request run on the identical tree. The clause is byte-identical in
// qualify-source and both OIDC jobs, so a dry run's evaluation of
// qualify-source proves the expression the OIDC jobs use.
const bleedingdevIntegrationEvidenceClause =
  "needs.select-integration-evidence.result == 'success' && ((needs.integration.result == 'success' && needs.select-integration-evidence.outputs.decision == 'run') || (needs.integration.result == 'skipped' && needs.select-integration-evidence.outputs.decision == 'reuse'))";
const bleedingdevIntegrationEvidenceJobs = Object.freeze([
  'qualify-source',
  'publish-sidecars',
  'publish',
]);
const integrationRunResult = Object.freeze({
  result: 'success',
  outputs: Object.freeze({ decision: 'run' }),
});
const integrationReuseResult = Object.freeze({
  result: 'success',
  outputs: Object.freeze({ decision: 'reuse' }),
});
// Consumer: publish-bleedingdev.yml — reconcile-sidecars decides `publish`
// when a staged sidecar version is not on npm yet and `reuse` when every one
// already is. publish-sidecars runs in cohort mode only on `publish`, and
// publish accepts a skipped publish-sidecars only on `reuse`.
const sidecarsPublishResult = Object.freeze({
  result: 'success',
  outputs: Object.freeze({ decision: 'publish' }),
});
const sidecarsReuseResult = Object.freeze({
  result: 'success',
  outputs: Object.freeze({ decision: 'reuse' }),
});
const bleedingdevSidecarDecisionCommand =
  'node scripts/ultramodern-publish/publish-sidecars.mjs --dry-run --out "$BLEEDINGDEV_RELEASE_DIR" --tag "$BLEEDINGDEV_PUBLISH_TAG" --github-output "$GITHUB_OUTPUT"';
const bleedingdevSidecarRereadCommands = Object.freeze([
  'node scripts/ultramodern-publish/publish-sidecars.mjs --dry-run --out "$BLEEDINGDEV_RELEASE_DIR" --tag "$BLEEDINGDEV_PUBLISH_TAG" --github-output "$RUNNER_TEMP/sidecar-decision"',
  'test "$(cat "$RUNNER_TEMP/sidecar-decision")" = \'decision=reuse\'',
]);

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectBleedingdevModeInputErrors(workflow, relativePath) {
  const errors = [];
  /** @param {Mapping | undefined} step */
  const normalizedRun = step =>
    normalizeShellContinuations(stripShellComments(String(step?.run ?? '')))
      .replace(/\s+/gu, ' ')
      .trim();
  const jobs = workflow.jobs ?? {};
  const inputs = mapping(workflowDispatch(workflow)?.inputs);
  const mode = mapping(inputs?.mode);
  const version = mapping(inputs?.version);
  const profile = mapping(inputs?.['sidecar_profile']);
  if (
    mode?.type !== 'choice' ||
    mode?.required !== true ||
    mode?.default !== 'cohort' ||
    JSON.stringify(mode?.options) !== JSON.stringify(['cohort', 'sidecars']) ||
    version?.required !== false ||
    version?.default !== ''
  ) {
    errors.push(
      `${relativePath} dispatch mode must be the required cohort/sidecars choice with cohort default and a conditional cohort version`,
    );
  }
  if (
    profile?.type !== 'choice' ||
    profile?.required !== true ||
    profile?.default !== 'parser' ||
    JSON.stringify(profile?.options) !==
      JSON.stringify(['parser', 'mf-sdk', 'tanstack-redact', 'mf-cohort'])
  ) {
    errors.push(
      `${relativePath} sidecar profile must be the required parser/mf-sdk/tanstack-redact/mf-cohort choice with parser default`,
    );
  }
  /** @param {string} value */
  const expression = value => ['${{', value, '}}'].join(' ');
  const profileExpression = expression('inputs.sidecar_profile');
  /** @param {unknown} env */
  const overridesProfile = env =>
    isObject(env) &&
    Object.hasOwn(env, 'BLEEDINGDEV_SIDECAR_PROFILE') &&
    env['BLEEDINGDEV_SIDECAR_PROFILE'] !== profileExpression;
  if (
    mapping(workflow.env)?.['BLEEDINGDEV_SIDECAR_PROFILE'] !==
      profileExpression ||
    Object.values(jobs).some(job => overridesProfile(job?.env)) ||
    workflowSteps(workflow).some(({ step }) => overridesProfile(step.env))
  ) {
    errors.push(
      `${relativePath} must bind the sidecar profile to dispatch through preparation, qualification and publication without job or step overrides`,
    );
  }
  const expectedConcurrency = expression(
    "inputs.dry_run == true && format('publish-bleedingdev-dry-run-{0}', github.run_id) || 'publish-bleedingdev'",
  );
  if (
    mapping(workflow.concurrency)?.group !== expectedConcurrency ||
    mapping(workflow.concurrency)?.['cancel-in-progress'] !== false
  ) {
    errors.push(
      `${relativePath} must keep one live-publication concurrency group across both modes and never cancel an active release`,
    );
  }
  if (mapping(workflow.env)?.['BLEEDINGDEV_PUBLISH_TAG'] !== 'latest') {
    errors.push(
      `${relativePath} both publication modes must pin the registry tag to latest`,
    );
  }
  const validation = jobs['publish-security']?.steps?.find(
    step => step.name === 'Validate publish inputs',
  );
  const validationRun = stripShellComments(String(validation?.run ?? ''));
  const modeCase = [
    'case "$PUBLISH_MODE" in',
    'cohort)',
    '[[ "$SIDECAR_PROFILE" == parser ]]',
    '[[ "$PUBLISH_VERSION" =~ ^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)-ultramodern\\.[1-9][0-9]*$ ]]',
    ';;',
    'sidecars)',
    '[[ "$SIDECAR_PROFILE" == parser || "$SIDECAR_PROFILE" == mf-sdk || "$SIDECAR_PROFILE" == tanstack-redact || "$SIDECAR_PROFILE" == mf-cohort ]] || exit 1',
    '[[ -z "$PUBLISH_VERSION" && -z "$RECOVERY_RUN_ID" && -z "$RECOVERY_RUN_ATTEMPT" && -z "$RECOVERY_QUALIFICATION_ATTEMPT" ]]',
    ';;',
    '*) exit 1 ;;',
    'esac',
  ].join(' ');
  const validationEnv = mapping(validation?.env);
  if (
    validation?.if !== undefined ||
    validationEnv?.['PUBLISH_MODE'] !== expression('inputs.mode') ||
    validationEnv?.['SIDECAR_PROFILE'] !== profileExpression ||
    validationEnv?.['PUBLISH_VERSION'] !== expression('inputs.version') ||
    validationEnv?.['RECOVERY_RUN_ID'] !==
      expression('inputs.recovery_run_id') ||
    validationEnv?.['RECOVERY_RUN_ATTEMPT'] !==
      expression('inputs.recovery_run_attempt') ||
    validationEnv?.['RECOVERY_QUALIFICATION_ATTEMPT'] !==
      expression('inputs.recovery_qualification_attempt') ||
    !normalizeShellContinuations(validationRun)
      .replace(/\s+/gu, ' ')
      .includes(modeCase)
  ) {
    errors.push(
      `${relativePath} publish-security must reject unknown modes or sidecar profiles, non-parser profiles in cohort mode and cohort version/recovery inputs in sidecars mode`,
    );
  }

  const registryChecks = workflowSteps(workflow).filter(
    ({ step }) =>
      runIncludes(step, 'publish-sidecars.mjs') &&
      runIncludes(step, '--check-registry'),
  );
  const expectedRegistryChecks = [
    {
      name: 'Check every sidecar name exists on npm',
      condition: "inputs.mode == 'cohort' && inputs.recovery_run_id == ''",
      command:
        'node scripts/ultramodern-publish/publish-sidecars.mjs --check-registry',
    },
    {
      name: 'Check selected sidecar names exist on npm',
      condition: "inputs.mode == 'sidecars'",
      command:
        'node scripts/ultramodern-publish/publish-sidecars.mjs --mode sidecars --profile "$BLEEDINGDEV_SIDECAR_PROFILE" --check-registry',
    },
  ];
  if (
    registryChecks.length !== expectedRegistryChecks.length ||
    expectedRegistryChecks.some(
      expected =>
        registryChecks.filter(
          ({ jobId, step }) =>
            jobId === 'publish-security' &&
            step.name === expected.name &&
            step.if === expected.condition &&
            normalizedRun(step) === expected.command,
        ).length !== 1,
    )
  ) {
    errors.push(
      `${relativePath} publish-security must keep exact full-cohort and dispatched-profile registry preflights`,
    );
  }

  for (const jobId of bleedingdevSidecarJobs) {
    const permissions = jobs[jobId]?.permissions ?? workflow.permissions;
    if (
      !isObject(permissions) ||
      Object.values(permissions).some(
        value => value !== 'read' && value !== 'none',
      )
    ) {
      errors.push(
        `${relativePath} job ${jobId} must keep every permission read-only during sidecar preparation and qualification`,
      );
    }
  }
  for (const jobId of ['publish', 'publish-sidecars']) {
    const job = jobs[jobId];
    if (
      job?.['runs-on'] !== 'ubuntu-24.04' ||
      job?.environment !== 'npm-publish' ||
      JSON.stringify(Object.entries(job?.permissions ?? {}).sort()) !==
        JSON.stringify(
          Object.entries({
            actions: 'read',
            contents: 'read',
            'id-token': 'write',
          }).sort(),
        )
    ) {
      errors.push(
        `${relativePath} job ${jobId} must use the hosted runner, npm-publish environment and only read permissions plus OIDC`,
      );
    }
  }

  return errors;
}

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectBleedingdevModeScheduleErrors(workflow, relativePath) {
  const errors = [];
  const jobs = workflow.jobs ?? {};
  /** @type {Record<string, string | { result: string, outputs: Record<string, string> }>} */
  const successfulResults = {
    ...Object.fromEntries(Object.keys(jobs).map(jobId => [jobId, 'success'])),
    'select-integration-evidence': integrationRunResult,
    'reconcile-sidecars': sidecarsPublishResult,
  };
  const context = {
    github: {
      actor: 'BleedingDev',
      triggering_actor: 'BleedingDev',
      repository_owner: 'ultramodernjs',
      ref: 'refs/heads/main-ultramodern',
    },
    inputs: { mode: 'cohort', dry_run: false, recovery_run_id: '' },
    vars: {},
  };
  /**
   * @param {string} jobId
   * @param {string} mode
   */
  const schedule = (
    jobId,
    mode,
    overrides = {},
    contextOverrides = {},
    cancelled = false,
  ) =>
    evaluateJobSchedule({
      workflow,
      jobId,
      results: {
        ...successfulResults,
        ...(jobId === 'record-publish-outcome'
          ? {
              publish: 'skipped',
              'publish-sidecars': 'skipped',
              'start-release-acceptance': 'skipped',
            }
          : {}),
        ...overrides,
      },
      context: {
        ...context,
        inputs: {
          ...context.inputs,
          mode,
          // The two jobs that run only in a cohort dry run.
          dry_run:
            jobId === 'validate-release' || jobId === 'record-publish-outcome',
        },
        ...contextOverrides,
      },
      cancelled,
    });
  /** @type {Array<[readonly string[], string, string]>} */
  const modeGroups = [
    [bleedingdevCohortJobs, 'cohort', 'sidecars'],
    [bleedingdevSidecarJobs, 'sidecars', 'cohort'],
  ];
  for (const [ids, ownMode, otherMode] of modeGroups) {
    for (const jobId of ids) {
      if (
        schedule(jobId, otherMode) ||
        schedule(jobId, '') ||
        schedule(jobId, 'unknown')
      ) {
        errors.push(
          `${relativePath} job ${jobId} must reject the other publication mode and unknown or missing modes`,
        );
      }
      if (
        ['actor', 'triggering_actor'].some(field =>
          schedule(
            jobId,
            ownMode,
            {},
            {
              github: { ...context.github, [field]: 'someone-else' },
            },
          ),
        ) ||
        schedule(
          jobId,
          ownMode,
          {},
          {
            github: { ...context.github, ref: 'refs/heads/untrusted' },
          },
        )
      ) {
        errors.push(
          `${relativePath} job ${jobId} must require the owner, triggering owner and trusted branch`,
        );
      }
    }
  }
  for (const jobId of [
    ...bleedingdevCohortJobs,
    ...bleedingdevSidecarJobs,
    'publish-sidecars',
  ]) {
    const mode = bleedingdevSidecarJobs.includes(jobId) ? 'sidecars' : 'cohort';
    if (schedule(jobId, mode, {}, {}, true)) {
      errors.push(
        `${relativePath} job ${jobId} must reject a cancelled run even when its prerequisites succeeded`,
      );
    }
  }
  if (schedule('publish-sidecars', 'sidecars', {}, {}, true)) {
    errors.push(
      `${relativePath} standalone publish-sidecars must reject a cancelled run even when its prerequisites succeeded`,
    );
  }
  const badResults = ['failure', 'cancelled', 'skipped', undefined];
  // A job that failed after writing its outputs still exposes them, so an
  // unsuccessful result is tried with the outputs a success would carry.
  /**
   * @param {string} jobId
   * @param {string | undefined} result
   */
  const withOutputs = (jobId, result) =>
    typeof successfulResults[jobId] === 'object' && result !== undefined
      ? { ...successfulResults[jobId], result }
      : result;
  const inactiveSidecars = Object.fromEntries(
    bleedingdevSidecarJobs.map(jobId => [jobId, 'skipped']),
  );
  const inactiveCohort = Object.fromEntries(
    bleedingdevCohortJobs.map(jobId => [jobId, 'skipped']),
  );
  const publicationPrerequisites = {
    cohort: [
      'publish-security',
      'select-integration-evidence',
      'integration',
      'qualify-source-compute',
      'qualify-source',
      'reconcile-sidecars',
      'accept-release',
      'rehearse-tractor',
    ],
    sidecars: ['publish-security', 'prepare-sidecars', 'qualify-sidecars'],
  };
  for (const [mode, prerequisites] of Object.entries(
    publicationPrerequisites,
  )) {
    const inactive = mode === 'cohort' ? inactiveSidecars : inactiveCohort;
    if (
      !schedule('publish-sidecars', mode, inactive) ||
      prerequisites.some(jobId =>
        badResults.some(result =>
          schedule('publish-sidecars', mode, {
            ...inactive,
            [jobId]: withOutputs(jobId, result),
          }),
        ),
      )
    ) {
      errors.push(
        `${relativePath} publish-sidecars must require every ${mode} prerequisite to succeed while surviving only the inactive branch skips`,
      );
    }
    if (
      schedule('publish-sidecars', mode, inactive, {
        inputs: { ...context.inputs, mode, dry_run: true },
      })
    ) {
      errors.push(
        `${relativePath} publish-sidecars must reject dry runs in both modes`,
      );
    }
  }
  if (
    schedule('publish-sidecars', 'unknown') ||
    schedule('publish-sidecars', '') ||
    ['actor', 'triggering_actor'].some(field =>
      ['cohort', 'sidecars'].some(mode =>
        schedule(
          'publish-sidecars',
          mode,
          {},
          {
            github: { ...context.github, [field]: 'someone-else' },
          },
        ),
      ),
    ) ||
    ['cohort', 'sidecars'].some(mode =>
      schedule(
        'publish-sidecars',
        mode,
        {},
        {
          github: { ...context.github, ref: 'refs/heads/untrusted' },
        },
      ),
    )
  ) {
    errors.push(
      `${relativePath} publish-sidecars must require an explicit mode, owner, triggering owner and trusted branch`,
    );
  }
  for (const [jobId, prerequisites] of Object.entries({
    publish: [...publicationPrerequisites.cohort, 'publish-sidecars'],
    'start-release-acceptance': ['publish', 'accept-release'],
    'qualify-sidecars': ['publish-security', 'prepare-sidecars'],
  })) {
    const mode = jobId === 'qualify-sidecars' ? 'sidecars' : 'cohort';
    const inactive = mode === 'cohort' ? inactiveSidecars : inactiveCohort;
    if (
      !schedule(jobId, mode, inactive) ||
      prerequisites.some(need =>
        badResults.some(result =>
          schedule(jobId, mode, {
            ...inactive,
            [need]: withOutputs(need, result),
          }),
        ),
      )
    ) {
      errors.push(
        `${relativePath} job ${jobId} must require successful prerequisites; failure, cancellation or skip must never authorize publication or a sidecar qualification receipt`,
      );
    }
  }
  // Both OIDC jobs accept a reused integration run only through a successful
  // reuse decision with integration skipped, and nothing else.
  for (const jobId of ['publish-sidecars', 'publish']) {
    const reused = {
      ...inactiveSidecars,
      'select-integration-evidence': integrationReuseResult,
      integration: 'skipped',
    };
    if (
      !schedule(jobId, 'cohort', reused) ||
      ['success', 'failure', 'cancelled'].some(result =>
        schedule(jobId, 'cohort', { ...reused, integration: result }),
      ) ||
      schedule(jobId, 'cohort', {
        ...inactiveSidecars,
        'select-integration-evidence': integrationReuseResult,
      }) ||
      schedule(jobId, 'cohort', {
        ...inactiveSidecars,
        integration: 'skipped',
      }) ||
      ['failure', 'cancelled', 'skipped'].some(result =>
        schedule(jobId, 'cohort', {
          ...reused,
          'select-integration-evidence': {
            result,
            outputs: { decision: 'reuse' },
          },
        }),
      )
    ) {
      errors.push(
        `${relativePath} job ${jobId} must accept skipped integration only with a successful reuse decision, and in-run integration only with a run decision`,
      );
    }
  }
  // reconcile-sidecars' decision gates both OIDC jobs. In cohort mode the
  // sidecar publisher runs only on `publish`, and publish runs after it passed
  // on `publish` or with it skipped on `reuse`, never on any other pair, so a
  // missing or unknown decision publishes nothing.
  /** @param {string} decision */
  const decided = (decision, result = 'success') => ({
    result,
    outputs: { decision },
  });
  const missingDecision = { result: 'success' };
  /** @param {{ result: string, outputs?: { decision: string } }} reconcile */
  const publisherWith = reconcile =>
    schedule('publish-sidecars', 'cohort', {
      ...inactiveSidecars,
      'reconcile-sidecars': reconcile,
    });
  if (
    !publisherWith(sidecarsPublishResult) ||
    [sidecarsReuseResult, missingDecision, decided('skip')].some(publisherWith)
  ) {
    errors.push(
      `${relativePath} publish-sidecars must run in cohort mode only when reconcile-sidecars decided publish`,
    );
  }
  /**
   * @param {unknown} sidecars
   * @param {unknown} reconcile
   */
  const publishWith = (sidecars, reconcile) =>
    schedule('publish', 'cohort', {
      ...inactiveSidecars,
      'publish-sidecars': sidecars,
      'reconcile-sidecars': reconcile,
    });
  if (
    !publishWith('success', sidecarsPublishResult) ||
    !publishWith('skipped', sidecarsReuseResult) ||
    [
      ['skipped', sidecarsPublishResult],
      ['skipped', missingDecision],
      ['skipped', decided('skip')],
      ['success', sidecarsReuseResult],
      ['success', missingDecision],
      ...['failure', 'cancelled', undefined].flatMap(result => [
        [result, sidecarsPublishResult],
        [result, sidecarsReuseResult],
      ]),
      ...['failure', 'cancelled', 'skipped'].flatMap(result => [
        ['skipped', decided('reuse', result)],
        ['success', decided('publish', result)],
      ]),
    ].some(([sidecars, reconcile]) => publishWith(sidecars, reconcile))
  ) {
    errors.push(
      `${relativePath} publish must require publish-sidecars to pass on a publish decision or to be skipped on a reuse decision, and nothing else`,
    );
  }
  // A dry run records its own outcome; a live cohort records it in
  // accept-bleedingdev-release.yml, so the recorder never runs live.
  const dryCohort = {
    ...inactiveSidecars,
    'validate-release': 'success',
    'publish-sidecars': 'skipped',
    publish: 'skipped',
    'start-release-acceptance': 'skipped',
  };
  const dryRun = { inputs: { ...context.inputs, dry_run: true } };
  if (
    !schedule('record-publish-outcome', 'cohort', dryCohort, dryRun) ||
    schedule(
      'record-publish-outcome',
      'cohort',
      { ...inactiveSidecars, 'validate-release': 'skipped' },
      { inputs: { ...context.inputs, dry_run: false } },
    ) ||
    [
      'publish-security',
      'accept-release',
      'rehearse-tractor',
      'validate-release',
    ].some(need =>
      badResults.some(result =>
        schedule(
          'record-publish-outcome',
          'cohort',
          { ...dryCohort, [need]: result },
          dryRun,
        ),
      ),
    )
  ) {
    errors.push(
      `${relativePath} the dry-run publish outcome must require every successful dry-run prerequisite, reject failed, cancelled, skipped or missing results, and never run for a live cohort`,
    );
  }

  return errors;
}

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectSidecarArtifactFlowErrors(workflow, relativePath) {
  const errors = [];
  const jobs = workflow.jobs ?? {};
  /** @param {string} value */
  const expression = value => ['${{', value, '}}'].join(' ');
  /** @param {Mapping | undefined} step */
  const normalizedRun = step =>
    normalizeShellContinuations(stripShellComments(String(step?.run ?? '')))
      .replace(/\s+/gu, ' ')
      .trim();
  const sidecarBundleName =
    'bleedingdev-sidecar-bundle-run-' +
    expression('github.run_id') +
    '-attempt-' +
    expression('github.run_attempt');
  const sidecarReceiptName =
    'bleedingdev-sidecar-qualification-run-' +
    expression('github.run_id') +
    '-attempt-' +
    expression('github.run_attempt');
  const bundlePath = '.modern/bleedingdev-sidecars/bundle';
  const receiptPath = '.modern/bleedingdev-sidecars/qualification.json';
  /** @param {Mapping} step @param {string} name @param {string} destination */
  const validDownload = (step, name, destination) => {
    const inputs = mapping(step.with);
    return (
      actionMatches(step, 'actions/download-artifact') &&
      inputs?.name === name &&
      inputs?.path === destination &&
      inputs?.repository === expression('github.repository') &&
      inputs?.['run-id'] === expression('github.run_id') &&
      inputs?.['github-token'] === expression('github.token')
    );
  };
  /** @param {Mapping} step @param {string} name @param {string} location */
  const validUpload = (step, name, location) => {
    const inputs = mapping(step.with);
    return (
      actionMatches(step, 'actions/upload-artifact') &&
      step.if === undefined &&
      inputs?.name === name &&
      inputs?.path === location &&
      inputs?.['include-hidden-files'] === true &&
      inputs?.['if-no-files-found'] === 'error'
    );
  };
  const prepareSteps = jobs['prepare-sidecars']?.steps ?? [];
  const prepareCommand =
    'node scripts/ultramodern-publish/prepare-sidecar-bundle.mjs --profile "$BLEEDINGDEV_SIDECAR_PROFILE" --out "$BLEEDINGDEV_SIDECAR_DIR"';
  if (
    normalizeNeeds(jobs['prepare-sidecars']).length !== 0 ||
    prepareSteps.filter(
      step => normalizedRun(step) === prepareCommand && step.if === undefined,
    ).length !== 1 ||
    prepareSteps.filter(step =>
      validUpload(step, sidecarBundleName, bundlePath),
    ).length !== 1
  ) {
    errors.push(
      `${relativePath} prepare-sidecars must prepare and upload exactly one immutable sidecar bundle bound to this run and attempt`,
    );
  }
  const qualifySteps = jobs['qualify-sidecars']?.steps ?? [];
  const qualifyCommand =
    'node scripts/ultramodern-publish/qualify-sidecar-bundle.mjs --out "$BLEEDINGDEV_SIDECAR_DIR" --receipt "$BLEEDINGDEV_SIDECAR_QUALIFICATION"';
  const publishBase =
    'node scripts/ultramodern-publish/publish-sidecars.mjs --mode sidecars --out "$BLEEDINGDEV_SIDECAR_DIR" --qualification "$BLEEDINGDEV_SIDECAR_QUALIFICATION"';
  const publishCommand = `${publishBase} --tag "$BLEEDINGDEV_PUBLISH_TAG"`;
  const verifyCommand = `${publishBase} --check-staging`;
  const dryCommand = `${publishCommand} --dry-run`;
  const contractTestCommand =
    'node --test scripts/ultramodern-publish/__tests__/sidecar-bundle.test.js scripts/ultramodern-publish/__tests__/sidecar-qualification.test.js scripts/ultramodern-publish/__tests__/sidecar-provenance.test.js scripts/ultramodern-publish/__tests__/sidecar-publish-lane.test.js scripts/ultramodern-publish/__tests__/packed-mf-sdk-probe.test.js scripts/ultramodern-publish/__tests__/packed-redact-probe.test.js scripts/ultramodern-publish/__tests__/candidate-set-separation.test.js scripts/ultramodern-publish/__tests__/mf-cohort-profile.test.js scripts/ultramodern-publish/__tests__/packed-mf-cohort-probe.test.js';
  const testAt = qualifySteps.findIndex(
    step =>
      normalizedRun(step) === contractTestCommand && step.if === undefined,
  );
  const qualifyAt = qualifySteps.findIndex(
    step => normalizedRun(step) === qualifyCommand && step.if === undefined,
  );
  const dryAt = qualifySteps.findIndex(
    step => normalizedRun(step) === dryCommand && step.if === undefined,
  );
  const uploadAt = qualifySteps.findIndex(step =>
    validUpload(step, sidecarReceiptName, receiptPath),
  );
  if (
    qualifySteps.filter(step =>
      validDownload(step, sidecarBundleName, bundlePath),
    ).length !== 1 ||
    testAt === -1 ||
    !(testAt < qualifyAt && qualifyAt < dryAt && dryAt < uploadAt)
  ) {
    errors.push(
      `${relativePath} qualify-sidecars must test and qualify the exact sidecar bundle, reconcile without publication, then upload its same-run qualification receipt`,
    );
  }
  const receiptSteps = workflowSteps(workflow).filter(
    ({ step }) =>
      runIncludes(step, 'qualify-sidecar-bundle.mjs') ||
      (actionMatches(step, 'actions/upload-artifact') &&
        String(mapping(step.with)?.name).includes(
          'bleedingdev-sidecar-qualification-',
        )),
  );
  if (
    receiptSteps.length !== 2 ||
    receiptSteps.some(({ jobId }) => jobId !== 'qualify-sidecars')
  ) {
    errors.push(
      `${relativePath} sidecar qualification receipts must be issued only by qualify-sidecars`,
    );
  }
  const publisherSteps = jobs['publish-sidecars']?.steps ?? [];
  const sidecarSteps = publisherSteps.filter(
    step => step.if === "inputs.mode == 'sidecars'",
  );
  if (
    sidecarSteps.filter(step =>
      validDownload(step, sidecarBundleName, bundlePath),
    ).length !== 1 ||
    sidecarSteps.filter(step =>
      validDownload(step, sidecarReceiptName, '.modern/bleedingdev-sidecars'),
    ).length !== 1 ||
    sidecarSteps.filter(step => normalizedRun(step) === verifyCommand)
      .length !== 1 ||
    sidecarSteps.filter(step => normalizedRun(step) === publishCommand)
      .length !== 1
  ) {
    errors.push(
      `${relativePath} publish-sidecars must download and verify the exact sidecar bundle and qualification receipt before standalone publication`,
    );
  }
  const verifyAt = publisherSteps.findIndex(
    step =>
      normalizedRun(step) === verifyCommand &&
      step.if === "inputs.mode == 'sidecars'",
  );
  const publishAt = publisherSteps.findIndex(
    step =>
      normalizedRun(step) === publishCommand &&
      step.if === "inputs.mode == 'sidecars'",
  );
  const bundleDownloadAt = publisherSteps.findIndex(
    step =>
      validDownload(step, sidecarBundleName, bundlePath) &&
      step.if === "inputs.mode == 'sidecars'",
  );
  const receiptDownloadAt = publisherSteps.findIndex(
    step =>
      validDownload(step, sidecarReceiptName, '.modern/bleedingdev-sidecars') &&
      step.if === "inputs.mode == 'sidecars'",
  );
  if (
    !(
      bundleDownloadAt >= 0 &&
      receiptDownloadAt >= 0 &&
      bundleDownloadAt < verifyAt &&
      receiptDownloadAt < verifyAt &&
      verifyAt < publishAt
    )
  ) {
    errors.push(
      `${relativePath} standalone sidecar publication must follow both exact artifact downloads and qualification verification`,
    );
  }
  for (const step of publisherSteps) {
    const name = String(mapping(step.with)?.name ?? '');
    if (
      (name.includes('BLEEDINGDEV_RELEASE_BUNDLE_ARTIFACT') ||
        name.includes('BLEEDINGDEV_RELEASE_ACCEPTANCE_ARTIFACT') ||
        runIncludes(step, 'run-release-acceptance.mjs') ||
        (runIncludes(step, 'publish-sidecars.mjs') &&
          !runIncludes(step, '--mode sidecars'))) &&
      step.if !== "inputs.mode == 'cohort'"
    ) {
      errors.push(
        `${relativePath} publish-sidecars must read cohort artifacts and receipts only in cohort mode`,
      );
    }
  }
  if (
    mapping(workflow.env)?.['BLEEDINGDEV_SIDECAR_DIR'] !== bundlePath ||
    mapping(workflow.env)?.['BLEEDINGDEV_SIDECAR_QUALIFICATION'] !== receiptPath
  ) {
    errors.push(
      `${relativePath} must pin sidecar artifact and qualification paths independently of the cohort`,
    );
  }
  return errors;
}

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectBleedingdevModeErrors(workflow, relativePath) {
  return [
    ...collectBleedingdevModeInputErrors(workflow, relativePath),
    ...collectBleedingdevModeScheduleErrors(workflow, relativePath),
    ...collectSidecarArtifactFlowErrors(workflow, relativePath),
  ];
}

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectBleedingdevPublishStructureErrors(workflow, relativePath) {
  if (relativePath !== bleedingdevPublishWorkflowPath) {
    return [];
  }
  const errors = collectBleedingdevModeErrors(workflow, relativePath);
  const jobs = workflow.jobs ?? {};

  for (const scope of elevatedPermissionScopes(
    workflow.permissions,
    bleedingdevGuardedPermissionScopes,
  )) {
    errors.push(
      `${relativePath} must not grant ${scope}: write at the workflow level`,
    );
  }
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!isObject(job)) {
      continue;
    }
    /** @type {string[]} */
    const allowed = Object.hasOwn(bleedingdevElevatedPermissionJobs, jobId)
      ? (bleedingdevElevatedPermissionJobs[jobId] ?? [])
      : [];
    for (const scope of elevatedPermissionScopes(
      job.permissions,
      bleedingdevGuardedPermissionScopes,
    )) {
      if (!allowed.includes(scope)) {
        errors.push(
          `${relativePath} job ${jobId} must not grant ${scope}: write; confined to ${Object.entries(
            bleedingdevElevatedPermissionJobs,
          )
            .map(([owner, scopes]) => `${owner} (${scopes.join(', ')})`)
            .join(', ')}`,
        );
      }
    }
  }

  // A release job that fails must turn the run red so `gh run rerun --failed`
  // can finish it; continue-on-error hides the failure behind a green run.
  for (const [jobId, job] of Object.entries(jobs)) {
    if (isObject(job) && 'continue-on-error' in job) {
      errors.push(
        `${relativePath} job ${jobId} must not set continue-on-error; let the run fail so the job can be rerun with gh run rerun --failed`,
      );
    }
  }
  for (const { jobId, step } of workflowSteps(workflow)) {
    if ('continue-on-error' in step) {
      errors.push(
        `${relativePath} job ${jobId} step ${step.name ?? step.id ?? '<unnamed>'} must not set continue-on-error; let the run fail so the job can be rerun with gh run rerun --failed`,
      );
    }
  }

  for (const [jobId, required] of Object.entries(bleedingdevRequiredNeeds)) {
    const needs = new Set(normalizeNeeds(jobs[jobId]));
    for (const requiredJob of required) {
      if (!needs.has(requiredJob)) {
        errors.push(
          `${relativePath} job ${jobId} must need ${requiredJob} so a registry or rehearsal failure stops the release before the expensive jobs finish`,
        );
      }
    }
  }
  // The release reaches integration through needs on its own commit: either
  // this run executes integration-test.yml, or select-integration-evidence,
  // which takes no dispatch input, proves a same-repository pull request run
  // of it on the identical tree. No other run's check is polled.
  if (
    jobs['integration']?.uses !== `./${integrationWorkflowPath}` ||
    !normalizeNeeds(jobs['qualify-source']).includes('integration')
  ) {
    errors.push(
      `${relativePath} job qualify-source must need an integration job that uses ./${integrationWorkflowPath}, so a commit with red integration is never qualified`,
    );
  }
  const qualificationNeeds = normalizeNeeds(jobs['qualify-source']);
  const computeNeeds = normalizeNeeds(jobs['qualify-source-compute']);
  if (
    qualificationNeeds.length !== 3 ||
    !qualificationNeeds.includes('qualify-source-compute') ||
    !qualificationNeeds.includes('select-integration-evidence') ||
    computeNeeds.length !== 1 ||
    !computeNeeds.includes('publish-security')
  ) {
    errors.push(
      `${relativePath} qualify-source must join integration, its evidence selection and qualify-source-compute before issuing a receipt`,
    );
  }
  const selector = jobs['select-integration-evidence'];
  const selectorSteps = Array.isArray(selector?.steps) ? selector.steps : [];
  const selectorCommands = selectorSteps.filter(step =>
    runIncludes(step, 'integration-evidence.mjs'),
  );
  if (
    selector?.uses !== undefined ||
    selector?.permissions !== undefined ||
    !exactlyOne(selectorCommands) ||
    stripShellComments(String(selectorCommands[0].run)).trim() !==
      'node scripts/ultramodern-publish/integration-evidence.mjs select' ||
    selectorCommands[0].id !== 'select' ||
    JSON.stringify(selectorSteps).includes('inputs.') ||
    JSON.stringify(selectorSteps).includes('github.event')
  ) {
    errors.push(
      `${relativePath} select-integration-evidence must run only the fixed integration-evidence.mjs select command with the workflow's read-only permissions and no dispatch input`,
    );
  }
  // The decision both OIDC jobs read comes from one fixed step, and the job
  // fails unless it is publish or reuse, so a broken wiring turns the run red
  // in every dry run instead of silently skipping both npm jobs live.
  /** @param {Mapping | undefined} step */
  const normalizedStepRun = step =>
    normalizeShellContinuations(stripShellComments(String(step?.run ?? '')))
      .replace(/\s+/gu, ' ')
      .trim();
  const reconciler = jobs['reconcile-sidecars'];
  const reconcileSteps = Array.isArray(reconciler?.steps)
    ? reconciler.steps
    : [];
  const decisionStep = '${{ steps.reconcile.outputs.decision }}';
  const decisionAt = reconcileSteps.findIndex(step => step.id === 'reconcile');
  const decisionCheckAt = reconcileSteps.findIndex(
    step =>
      mapping(step.env)?.['SIDECAR_DECISION'] === decisionStep &&
      [
        'case "$SIDECAR_DECISION" in',
        'publish)',
        'reuse)',
        '*) exit 1 ;;',
      ].every(part => normalizedStepRun(step).includes(part)),
  );
  if (
    JSON.stringify(reconciler?.outputs) !==
      JSON.stringify({
        decision: decisionStep,
        attempt: actionExpression('github.run_attempt'),
      }) ||
    reconcileSteps.filter(step => step.id === 'reconcile').length !== 1 ||
    reconcileSteps[decisionAt]?.if !== undefined ||
    normalizedStepRun(reconcileSteps[decisionAt]) !==
      bleedingdevSidecarDecisionCommand ||
    decisionCheckAt <= decisionAt ||
    reconcileSteps[decisionCheckAt]?.if !== undefined
  ) {
    errors.push(
      `${relativePath} reconcile-sidecars must output only the decision of its fixed publish-sidecars.mjs --dry-run step and the attempt that read npm, and fail unless that decision is publish or reuse`,
    );
  }
  // `gh run rerun --failed` keeps reconcile-sidecars' outputs from the attempt
  // that ran it, so a decision from an earlier attempt is read again from npm
  // in the publish job, right before the first cohort upload, and must still
  // be reuse.
  const publishSteps = Array.isArray(jobs['publish']?.steps)
    ? jobs['publish'].steps
    : [];
  /** @param {Mapping} step */
  const rereads = step =>
    JSON.stringify(
      normalizeShellContinuations(stripShellComments(String(step?.run ?? '')))
        .split('\n')
        .map(line => line.replace(/\s+/gu, ' ').trim())
        .filter(Boolean),
    ) === JSON.stringify(bleedingdevSidecarRereadCommands);
  const rereadAt = publishSteps.findIndex(rereads);
  const cohortUploadAt = publishSteps.findIndex(step =>
    normalizedStepRun(step).includes(
      'node scripts/ultramodern-publish/prepare-bleedingdev-packages.mjs --publish-existing',
    ),
  );
  if (
    mapping(publishSteps[cohortUploadAt]?.env)?.['GH_TOKEN'] !==
    actionExpression('github.token')
  ) {
    errors.push(
      `${relativePath} publish must authenticate artifact-source reads with the job token`,
    );
  }
  const bundleAt = publishSteps.findIndex(
    step =>
      actionMatches(step, 'actions/download-artifact') &&
      mapping(step.with)?.path === '.modern/bleedingdev-publish' &&
      String(mapping(step.with)?.name).includes(
        'BLEEDINGDEV_RELEASE_BUNDLE_ARTIFACT',
      ),
  );
  if (
    publishSteps.filter(rereads).length !== 1 ||
    publishSteps[rereadAt]?.if !==
      'needs.reconcile-sidecars.outputs.attempt != github.run_attempt' ||
    !(bundleAt >= 0 && bundleAt < rereadAt && rereadAt === cohortUploadAt - 1)
  ) {
    errors.push(
      `${relativePath} publish must read the sidecars from npm again, right before the cohort upload, whenever reconcile-sidecars' decision comes from an earlier attempt, and require reuse`,
    );
  }
  for (const jobId of bleedingdevIntegrationEvidenceJobs) {
    const condition = typeof jobs[jobId]?.if === 'string' ? jobs[jobId].if : '';
    if (
      condition.split(bleedingdevIntegrationEvidenceClause).length !== 2 ||
      condition.split('needs.integration.result').length !== 3 ||
      condition.split('needs.select-integration-evidence.').length !== 4
    ) {
      errors.push(
        `${relativePath} job ${jobId} must gate on the one integration evidence clause, byte-identical in qualify-source, publish-sidecars and publish`,
      );
    }
  }
  const qualificationContext = {
    github: {
      actor: 'BleedingDev',
      ref: 'refs/heads/main-ultramodern',
      repository_owner: 'ultramodernjs',
      triggering_actor: 'BleedingDev',
    },
    inputs: { mode: 'cohort', dry_run: false, recovery_run_id: '' },
    vars: {},
  };
  const qualificationResults = {
    'publish-security': 'success',
    'select-integration-evidence': integrationRunResult,
    integration: 'success',
    'qualify-source-compute': 'success',
  };
  const reuseResults = {
    ...qualificationResults,
    'select-integration-evidence': integrationReuseResult,
    integration: 'skipped',
  };
  /** @param {Record<string, unknown>} results */
  const schedulesQualification = (results, context = qualificationContext) =>
    evaluateJobSchedule({
      workflow,
      jobId: 'qualify-source',
      results,
      context,
    });
  /**
   * @param {string} result
   * @param {string} [decision]
   */
  const selection = (result, decision) =>
    decision === undefined ? { result } : { result, outputs: { decision } };
  if (
    !schedulesQualification(qualificationResults) ||
    !schedulesQualification(reuseResults) ||
    ['integration', 'qualify-source-compute'].some(jobId =>
      ['failure', 'cancelled', 'skipped'].some(result =>
        schedulesQualification({ ...qualificationResults, [jobId]: result }),
      ),
    ) ||
    ['failure', 'cancelled', 'success'].some(result =>
      schedulesQualification({ ...reuseResults, integration: result }),
    ) ||
    ['failure', 'cancelled', 'skipped'].some(result =>
      [undefined, 'run', 'reuse'].some(decision =>
        [reuseResults, qualificationResults].some(results =>
          schedulesQualification({
            ...results,
            'select-integration-evidence': selection(result, decision),
          }),
        ),
      ),
    ) ||
    [undefined, '', 'skip', 'REUSED'].some(decision =>
      schedulesQualification({
        ...reuseResults,
        'select-integration-evidence': selection('success', decision),
      }),
    ) ||
    schedulesQualification({
      ...reuseResults,
      'qualify-source-compute': 'skipped',
    }) ||
    schedulesQualification(reuseResults, {
      ...qualificationContext,
      inputs: { ...qualificationContext.inputs, mode: 'sidecars' },
    }) ||
    ['actor', 'triggering_actor'].some(field =>
      [qualificationResults, reuseResults].some(results =>
        schedulesQualification(results, {
          ...qualificationContext,
          github: { ...qualificationContext.github, [field]: 'someone-else' },
        }),
      ),
    ) ||
    evaluateJobSchedule({
      workflow,
      jobId: 'qualify-source',
      results: reuseResults,
      context: qualificationContext,
      cancelled: true,
    })
  ) {
    errors.push(
      `${relativePath} qualify-source must require successful qualification and either successful in-run integration or a skipped integration with a successful reuse decision; failure, cancellation or any other skip must never authorize a source receipt`,
    );
  }
  /** @param {ReturnType<typeof selection>} selected */
  const schedulesIntegration = selected =>
    evaluateJobSchedule({
      workflow,
      jobId: 'integration',
      results: {
        ...qualificationResults,
        'select-integration-evidence': selected,
      },
      context: qualificationContext,
    });
  if (
    !schedulesIntegration(integrationRunResult) ||
    schedulesIntegration(integrationReuseResult) ||
    schedulesIntegration(selection('success')) ||
    schedulesIntegration(selection('failure', 'run'))
  ) {
    errors.push(
      `${relativePath} integration must run exactly when select-integration-evidence succeeded and decided run`,
    );
  }
  const receiptSteps = workflowSteps(workflow).filter(
    ({ step }) =>
      runIncludes(step, 'source-qualification.mjs create') ||
      (actionMatches(step, 'actions/upload-artifact') &&
        String(mapping(step.with)?.name).includes(
          'BLEEDINGDEV_SOURCE_QUALIFICATION_ARTIFACT',
        )),
  );
  if (
    receiptSteps.length !== 2 ||
    receiptSteps.some(
      ({ jobId, step }) =>
        jobId !== 'qualify-source' ||
        step.if !== "inputs.recovery_run_id == ''",
    )
  ) {
    errors.push(
      `${relativePath} source qualification receipts must be created and uploaded only by the successful qualify-source join in the source lane`,
    );
  }
  const securitySteps = Array.isArray(jobs['publish-security']?.steps)
    ? jobs['publish-security'].steps
    : [];
  const sourcePreflight = securitySteps.filter(step =>
    runIncludes(step, 'workflow.mjs reject-published-source'),
  );
  if (
    !exactlyOne(sourcePreflight) ||
    sourcePreflight[0].if !==
      "inputs.mode == 'cohort' && inputs.recovery_run_id == ''" ||
    sourcePreflight[0]['continue-on-error'] !== undefined ||
    mapping(sourcePreflight[0].env)?.['PUBLISH_VERSION'] !==
      '${{ inputs.version }}' ||
    stripShellComments(String(sourcePreflight[0].run)).trim() !==
      'node scripts/ultramodern-publish/workflow.mjs reject-published-source'
  ) {
    errors.push(
      `${relativePath} publish-security must reject an already published source cohort before compiler and integration work, only for fresh cohorts and with the requested version`,
    );
  }
  if (
    !securitySteps.some(
      step =>
        typeof step?.run === 'string' &&
        /^node scripts\/ultramodern-publish\/publish-sidecars\.mjs --check-registry$/mu.test(
          stripShellComments(step.run),
        ),
    )
  ) {
    errors.push(
      `${relativePath} job publish-security must run publish-sidecars.mjs --check-registry so a never-bootstrapped sidecar fails the release at t=0`,
    );
  }

  // The Tractor baseline advances after every accepted adoption. Pinning it in
  // workflow YAML turns each advance into a workflow edit, and a workflow edit
  // landing during a publish run makes GitHub refuse that run's GITHUB_TOKEN
  // the release tag. Both lanes read the one reviewed pin file instead.
  for (const jobId of ['rehearse-tractor']) {
    if (
      jobs[jobId]?.uses !==
        './.github/workflows/ultramodern-tractor-downstream.yml' ||
      (isObject(jobs[jobId]?.with) && 'tractor_ref' in jobs[jobId].with)
    ) {
      errors.push(
        `${relativePath} job ${jobId} must call ultramodern-tractor-downstream.yml without a tractor_ref; the baseline lives in ${tractorBaselinePinPath}`,
      );
    }
  }
  for (const { jobId, step } of workflowSteps(workflow)) {
    if (typeof step.run !== 'string') continue;
    const command = stripShellComments(step.run);
    const hasInlineNode = shellCommandWords(
      normalizeShellContinuations(command),
    ).some(words => {
      const index = words.findIndex(word =>
        /(?:^|[/(])node(?:\.exe)?$/u.test(word),
      );
      if (index === -1) return false;
      const args = words.slice(index + 1);
      /** @param {string | undefined} value */
      const fixedScript = value =>
        value !== undefined && /^scripts\/[A-Za-z0-9_./-]+\.m?js$/u.test(value);
      if (args[0] === '--test') {
        return args.length < 2 || args.slice(1).some(arg => !fixedScript(arg));
      }
      return !fixedScript(args[0]);
    });
    if (command.includes('<<') || hasInlineNode) {
      errors.push(
        `${relativePath} job ${jobId} must use fixed Node script entrypoints, not inline programs`,
      );
    }
  }

  const actualJobs = Object.keys(jobs).sort();
  const unexpectedJobs = actualJobs.filter(
    jobId => !bleedingdevPublishJobs.includes(jobId),
  );
  const missingJobs = bleedingdevPublishJobs.filter(
    jobId => !actualJobs.includes(jobId),
  );
  if (unexpectedJobs.length > 0 || missingJobs.length > 0) {
    errors.push(
      `${relativePath} job set must be exactly ${bleedingdevPublishJobs.join(
        ', ',
      )}${
        unexpectedJobs.length > 0
          ? `; unexpected: ${unexpectedJobs.join(', ')}`
          : ''
      }${missingJobs.length > 0 ? `; missing: ${missingJobs.join(', ')}` : ''}`,
    );
  }

  const tag = isObject(workflow.env)
    ? workflow.env['BLEEDINGDEV_PUBLISH_TAG']
    : undefined;
  if (tag !== bleedingdevPublishTag) {
    errors.push(
      `${relativePath} BLEEDINGDEV_PUBLISH_TAG must be ${bleedingdevPublishTag}, found ${String(
        tag,
      )}`,
    );
  }
  return errors;
}

// Consumer: .github/workflows/integration-test.yml — the integration gate
// runs on every pull request and merge-queue entry and is called by the
// release on the exact commit it publishes. Each suite is its own matrix job:
// a second suite step in one job would run only on the implicit success() of
// the first, so a red suite would hide the rest.
const integrationWorkflowPath = '.github/workflows/integration-test.yml';
const integrationTriggers = Object.freeze([
  'pull_request',
  'merge_group',
  'workflow_call',
]);
const testScriptPattern = /\btest:[\w:-]+/u;
const suiteConditionPattern = /^matrix\.suite\s*==\s*'([\w-]+)'$/u;

/** @param {Array<[string, unknown[]]>} axes */
function matrixProduct(axes) {
  /** @type {Mapping[]} */
  let combinations = [{}];
  for (const [key, values] of axes) {
    combinations = combinations.flatMap(combination =>
      values.map(value => ({ ...combination, [key]: value })),
    );
  }
  return combinations;
}

// Include entries can decorate an axis combination or add a standalone job.
// Only original combinations can be decorated by later include entries.
/** @param {unknown} matrix @returns {Mapping[]} */
function expandIntegrationMatrix(matrix) {
  if (!isObject(matrix)) return [];
  const axes = Object.entries(matrix).filter(isMatrixAxis);
  /**
   * @param {Mapping} combination
   * @returns {boolean}
   */
  const excluded = combination =>
    (Array.isArray(matrix.exclude) ? matrix.exclude : []).some(
      /** @param {unknown} rule */
      rule =>
        isObject(rule) &&
        Object.entries(rule).every(
          ([key, value]) => String(combination[key]) === String(value),
        ),
    );
  const originals =
    axes.length === 0
      ? []
      : matrixProduct(axes).filter(combination => !excluded(combination));
  const combinations = originals.map(combination => ({ ...combination }));
  for (const include of Array.isArray(matrix.include) ? matrix.include : []) {
    if (!isObject(include)) continue;
    let decorated = false;
    for (const [index, original] of originals.entries()) {
      if (
        Object.entries(include).every(
          ([key, value]) =>
            !(key in original) || String(original[key]) === String(value),
        )
      ) {
        combinations[index] = { ...combinations[index], ...include };
        decorated = true;
      }
    }
    if (!decorated) combinations.push({ ...include });
  }
  return combinations;
}

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectFrameworkPartitionErrors(workflow, relativePath) {
  // Every integration job runs on Depot, fallback included.
  const linuxRunner = [
    '${{',
    "vars.DEPOT_LINUX_RUNNER || 'depot-ubuntu-24.04-8'",
    '}}',
  ].join(' ');
  const windowsRunner = 'depot-windows-2025-16';
  const job = workflow.jobs?.['integration'];
  const combinations = expandIntegrationMatrix(mapping(job?.strategy)?.matrix);
  const platforms = ['Linux', 'Windows'];
  const expected = platforms.flatMap(platform => [
    ...Array.from({ length: 6 }, (_, index) => ({
      platform,
      runner: platform === 'Linux' ? linuxRunner : windowsRunner,
      suite: 'framework',
      framework_suite: 'core',
      shard: `${index + 1}/6`,
    })),
    ...['generator-workspace', 'generator-bff'].map(frameworkSuite => ({
      platform,
      runner: platform === 'Linux' ? linuxRunner : windowsRunner,
      suite: `framework-${frameworkSuite}`,
      framework_suite: frameworkSuite,
    })),
  ]);
  const frameworkCombinations = combinations.filter(combination =>
    String(combination.suite).startsWith('framework'),
  );
  /** @param {Mapping} combination */
  const key = ({ platform, runner, suite, framework_suite, shard }) =>
    JSON.stringify([platform, runner, suite, framework_suite, shard]);
  const complete =
    frameworkCombinations.length === expected.length &&
    expected.every(
      combination =>
        frameworkCombinations.filter(actual => key(actual) === key(combination))
          .length === 1,
    );
  const errors = [];
  if (!complete) {
    errors.push(
      `${relativePath} integration must schedule six core shards and exactly one unsharded generator-workspace and generator-bff job on Linux and Windows`,
    );
  }
  const expectedJobs = [
    ...expected,
    {
      platform: 'Linux',
      runner: linuxRunner,
      suite: 'rstest-adapter',
    },
    {
      platform: 'Windows',
      runner: windowsRunner,
      suite: 'rstest-adapter',
    },
    {
      platform: 'Linux',
      runner: linuxRunner,
      suite: 'utils',
    },
  ];
  if (
    combinations.length !== expectedJobs.length ||
    !expectedJobs.every(
      combination =>
        combinations.filter(actual => key(actual) === key(combination))
          .length === 1,
    )
  ) {
    errors.push(
      `${relativePath} integration must schedule exactly 19 jobs on their required runners: all core shards, generators, Linux and Windows adapters, and Linux package utilities`,
    );
  }
  const selector = mapping(job?.env)?.['MODERN_TEST_FRAMEWORK_SUITE'];
  const selectorPattern =
    /^\s*\$\{\{\s*matrix\.framework_suite\s*\|\|\s*'full'\s*\}\}\s*$/u;
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  const selectorOverride = steps.some(
    step =>
      isObject(step) &&
      (mapping(step.env)?.['MODERN_TEST_FRAMEWORK_SUITE'] !== undefined ||
        /\bMODERN_TEST_FRAMEWORK_SUITE\s*=/u.test(String(step.run ?? '')) ||
        (testScriptPattern.test(stripShellComments(String(step.run ?? ''))) &&
          Boolean(step['continue-on-error']))),
  );
  const generatorCommands = ['generator-workspace', 'generator-bff'].every(
    suite => {
      const suiteSteps = steps.filter(
        step =>
          isObject(step) &&
          suiteConditionPattern.exec(String(step.if).trim())?.[1] ===
            `framework-${suite}` &&
          runIncludes(step, 'test:framework:prepared'),
      );
      return (
        exactlyOne(suiteSteps) &&
        !/--shard(?:\s|=|$)/u.test(
          stripShellComments(String(suiteSteps[0].run)),
        ) &&
        !runIncludes(suiteSteps[0], 'matrix.shard') &&
        !Boolean(suiteSteps[0]['continue-on-error'])
      );
    },
  );
  if (
    typeof selector !== 'string' ||
    !selectorPattern.test(selector) ||
    selectorOverride ||
    Boolean(job?.['continue-on-error']) ||
    !generatorCommands
  ) {
    errors.push(
      `${relativePath} integration must select each framework partition from matrix.framework_suite and run both generator jobs without sharding, selector overrides or continue-on-error`,
    );
  }
  // No aggregate gate: the ruleset requires the real shard and generator
  // contexts above directly, so every integration job is its own protection.
  return errors;
}

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectIntegrationConcurrencyErrors(workflow, relativePath) {
  const concurrency = mapping(workflow.concurrency);
  const group =
    typeof concurrency?.group === 'string'
      ? /^\s*\$\{\{([\s\S]+)\}\}\s*$/u.exec(concurrency.group)?.[1]
      : undefined;
  const directRef = 'refs/pull/209/merge';
  const directGithub = {
    event_name: 'pull_request',
    repository: 'BleedingDev/ultramodern.js',
    repository_id: '42',
    ref: directRef,
    workflow: 'Integration Test',
    workflow_ref: `BleedingDev/ultramodern.js/${integrationWorkflowPath}@${directRef}`,
    head_ref: 'main',
    event: { pull_request: { number: 209 } },
    run_id: '1001',
    run_attempt: '1',
  };
  const cases = [
    { github: directGithub, key: 'pr-209', cancel: true },
    {
      github: { ...directGithub, run_id: '1002' },
      key: 'pr-209',
      cancel: true,
    },
    {
      github: { ...directGithub, workflow: 'Renamed integration check' },
      key: 'pr-209',
      cancel: true,
    },
    {
      github: {
        ...directGithub,
        ref: 'refs/pull/210/merge',
        workflow_ref:
          'BleedingDev/ultramodern.js/.github/workflows/integration-test.yml@refs/pull/210/merge',
        event: { pull_request: { number: 210 } },
      },
      key: 'pr-210',
      cancel: true,
    },
    {
      github: {
        ...directGithub,
        workflow_ref:
          'BleedingDev/ultramodern.js/.github/workflows/publish-bleedingdev.yml@refs/pull/209/merge',
      },
      key: 'run-1001-attempt-1',
      cancel: false,
    },
    ...['push', 'merge_group', 'workflow_dispatch', 'workflow_call'].flatMap(
      eventName =>
        [
          ['1001', '1'],
          ['1002', '1'],
          ['1001', '2'],
        ].map(([runId, runAttempt]) => ({
          github: {
            ...directGithub,
            event_name: eventName,
            ref: 'refs/heads/main-ultramodern',
            workflow_ref:
              'BleedingDev/ultramodern.js/.github/workflows/integration-test.yml@refs/heads/main-ultramodern',
            run_id: runId,
            run_attempt: runAttempt,
          },
          key: `run-${runId}-attempt-${runAttempt}`,
          cancel: false,
        })),
    ),
  ];
  /**
   * @param {unknown} condition
   * @param {Mapping} github
   */
  const evaluates = (condition, github) =>
    evaluateJobSchedule({
      workflow: { jobs: { probe: { if: condition } } },
      jobId: 'probe',
      context: { github },
    });
  if (
    group === undefined ||
    cases.some(
      ({ github, key, cancel }) =>
        evaluates(concurrency?.['cancel-in-progress'], github) !== cancel ||
        !evaluates(`(${group}) == 'integration-test-42-${key}'`, github),
    )
  ) {
    return [
      `${relativePath} integration concurrency must cancel only direct pull requests, isolate different PRs, and preserve every reusable, release, merge-queue and manual run attempt`,
    ];
  }
  return [];
}

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectIntegrationGateErrors(workflow, relativePath) {
  if (relativePath !== integrationWorkflowPath) {
    return [];
  }
  const triggers = getTriggers(workflow);
  const errors = integrationTriggers
    .filter(trigger => !triggers.includes(trigger))
    .map(
      trigger =>
        `${relativePath} must trigger on ${trigger}: integration gates pull requests, the merge queue and the release`,
    );
  if (isObject(workflow.on)) {
    for (const [event, config] of Object.entries(workflow.on)) {
      if (
        isObject(config) &&
        ['paths', 'paths-ignore'].some(filter => filter in config)
      ) {
        errors.push(
          `${relativePath} on.${event} must not filter paths: a required check has to report on every change`,
        );
      }
    }
  }
  /** @type {Map<string, Array<string | undefined>>} */
  const suitesByJob = new Map();
  for (const { jobId, job, step } of workflowSteps(workflow)) {
    if (
      typeof step.run !== 'string' ||
      !testScriptPattern.test(stripShellComments(step.run))
    ) {
      continue;
    }
    const strategy = job['strategy'];
    const matrixSuites = expandIntegrationMatrix(
      isObject(strategy) ? strategy['matrix'] : undefined,
    ).map(combination => combination.suite);
    const suite = suiteConditionPattern.exec(
      typeof step.if === 'string' ? step.if.trim() : '',
    )?.[1];
    const seen = suitesByJob.get(jobId) ?? [];
    suitesByJob.set(jobId, [...seen, suite]);
    if (
      suite === undefined ||
      seen.includes(suite) ||
      !Array.isArray(matrixSuites) ||
      !matrixSuites.includes(suite)
    ) {
      errors.push(
        `${relativePath} job ${jobId} step ${step.name ?? '<unnamed>'} must run one suite per job, selected by if: matrix.suite == '<suite>' from the job's matrix.suite`,
      );
    }
  }
  // A sharded suite must run every slice on every platform: shards 1/N
  // through N/N, once each, in the matrix GitHub actually expands (axes minus
  // exclude). A dropped or duplicated shard would silently lose tests.
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    const matrix = isObject(job) ? mapping(job.strategy)?.matrix : undefined;
    if (!isObject(matrix) || matrix.shard === undefined) continue;
    const axes = Object.entries(matrix).filter(isMatrixAxis);
    const combinations = expandIntegrationMatrix(matrix);
    /** @type {string[]} */
    const shards = Array.isArray(matrix.shard) ? matrix.shard.map(String) : [];
    const expected = shards.map((_, index) => `${index + 1}/${shards.length}`);
    const shardedSuites = new Set(
      (Array.isArray(job.steps) ? job.steps : [])
        .filter(step => isObject(step) && runIncludes(step, 'matrix.shard'))
        .map(step => suiteConditionPattern.exec(String(step.if).trim())?.[1]),
    );
    /** @param {Mapping} combination */
    const isShardedSuite = ({ suite }) =>
      (suite === undefined || typeof suite === 'string') &&
      shardedSuites.has(suite);
    /** @type {Map<string, string[]>} */
    const groups = new Map();
    for (const { shard, ...rest } of combinations) {
      if (!isShardedSuite(rest)) continue;
      const key = JSON.stringify(
        Object.fromEntries(
          axes
            .filter(([key]) => key !== 'shard')
            .map(([key]) => [key, rest[key]]),
        ),
      );
      groups.set(key, [...(groups.get(key) ?? []), String(shard)]);
    }
    const expectedGroups = matrixProduct(
      axes.filter(([key]) => key !== 'shard'),
    )
      .filter(isShardedSuite)
      .map(combination => JSON.stringify(combination));
    const complete =
      shards.length > 1 &&
      shards.every((shard, index) => shard === expected[index]) &&
      groups.size > 0 &&
      expectedGroups.every(key => groups.has(key)) &&
      [...groups.values()].every(
        scheduled =>
          scheduled.length === expected.length &&
          expected.every(shard => scheduled.includes(shard)),
      );
    if (!complete) {
      errors.push(
        `${relativePath} job ${jobId} must schedule shards 1/N through N/N exactly once for every sharded suite combination, so the shards together run the whole suite`,
      );
    }
  }
  // A suite without its step would be a green job that tests nothing.
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    const matrixSuites = isObject(job)
      ? [
          ...new Set(
            expandIntegrationMatrix(mapping(job.strategy)?.matrix).map(
              combination => combination.suite,
            ),
          ),
        ]
      : [];
    for (const suite of matrixSuites.filter(
      suite => typeof suite === 'string',
    )) {
      if (!(suitesByJob.get(jobId) ?? []).includes(suite)) {
        errors.push(
          `${relativePath} job ${jobId} matrix suite ${suite} has no step gated by if: matrix.suite == '${suite}', so that job would pass without testing anything`,
        );
      }
    }
  }
  errors.push(...collectFrameworkPartitionErrors(workflow, relativePath));
  errors.push(...collectIntegrationConcurrencyErrors(workflow, relativePath));
  return errors;
}

// actions/cache versions an entry by the literal path strings, so a `..` or
// `.` segment spelling of a directory never shares an entry with its normalized
// spelling and hides which directory is cached. Pass a normalized path.
const cacheActionPattern = /^actions\/cache(?:\/(?:restore|save))?@/iu;
const relativePathSegmentPattern = /(?:^|[\\/])\.{1,2}(?=[\\/]|$)/u;

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectCachePathErrors(workflow, relativePath) {
  const errors = [];
  for (const { jobId, step } of workflowSteps(workflow)) {
    const cachePath = mapping(step.with)?.path;
    if (
      typeof step.uses !== 'string' ||
      !cacheActionPattern.test(step.uses) ||
      typeof cachePath !== 'string'
    ) {
      continue;
    }
    for (const line of cachePath.split('\n')) {
      if (relativePathSegmentPattern.test(line.trim())) {
        errors.push(
          `${relativePath} job ${jobId} step ${step.name ?? step.id ?? '<unnamed>'} caches ${line.trim()}, which contains a .. or . segment; pass the normalized path (e.g. from the step that provisions it)`,
        );
      }
    }
  }
  return errors;
}

// The `runner` context is unavailable in workflow- and job-level env, so a
// `runner.*` expression there fails the run before any step starts. Export
// runner paths from a step through GITHUB_ENV instead.
const runnerContextPattern = /\$\{\{[^}]*\brunner\./u;

/**
 * @param {Mapping} workflow
 * @param {string} relativePath
 */
function collectEnvRunnerContextErrors(workflow, relativePath) {
  const scopes = [['workflow', workflow.env]];
  if (isObject(workflow.jobs)) {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      scopes.push([`job ${jobId}`, isObject(job) ? job.env : undefined]);
    }
  }
  const errors = [];
  for (const [scope, env] of scopes) {
    if (!isObject(env)) continue;
    for (const [name, value] of Object.entries(env)) {
      if (typeof value === 'string' && runnerContextPattern.test(value)) {
        errors.push(
          `${relativePath} ${scope} env ${name} reads the runner context, which workflow- and job-level env cannot access; export it from a step through GITHUB_ENV`,
        );
      }
    }
  }
  return errors;
}

/**
 * Release gates must run whole suites. A node:test filter flag (argv or
 * NODE_OPTIONS) silently drops cases, so a qualify step can go green on a
 * suite that is partly skipped or sharded.
 */
const testFilterFlagPattern =
  /--test-(?:skip-pattern|name-pattern|only|shard)\b/u;

/**
 * @param {unknown} workflow
 * @param {string} content
 */
const collectTestFilterFindings = (workflow, content) => {
  /** @type {Finding[]} */
  const findings = [];
  walkValues(workflow, (value, valuePath) => {
    if (
      typeof value !== 'string' ||
      !(valuePath.at(-1) === 'run' || valuePath.includes('env'))
    ) {
      return;
    }
    const match = stripShellComments(value).match(testFilterFlagPattern);
    if (match !== null) {
      findings.push(
        sourceFinding(
          content,
          new RegExp(escapeRegExp(match[0]), 'u'),
          match[0],
        ),
      );
    }
  });
  return findings;
};

/**
 * CI must never decide at runtime to skip itself. A step that diffs against a
 * guessed base (the old skipCI.js diffed `origin/main`, a branch this fork
 * does not target) and gates later steps on its output turns required checks
 * green without running them. Trigger-level `paths-ignore` is the one place to
 * skip docs-only changes, and it must never hide workflow edits.
 */
const skipGatePatterns = [
  /\bskipCI\b/u,
  /\bsteps\.skip-ci\b/u,
  /\bgit\s+diff\b[^\n]*\borigin\/main(?![\w-])/u,
];

/**
 * @param {unknown} workflow
 * @param {string} content
 */
const collectSkipGateFindings = (workflow, content) => {
  /** @type {Finding[]} */
  const findings = [];
  walkValues(workflow, value => {
    if (typeof value !== 'string') {
      return;
    }
    for (const pattern of skipGatePatterns) {
      const match = value.match(pattern);
      if (match !== null) {
        findings.push(
          sourceFinding(
            content,
            new RegExp(escapeRegExp(match[0]), 'u'),
            match[0],
          ),
        );
      }
    }
  });
  return findings;
};

// The same gate under any name: a step that lists changed files (git diff,
// a changed-files action) whose outputs decide whether later steps run.
const changeDetectionRunPattern =
  /\bgit\s+(?:diff|log|show|whatchanged)\b[^\n]*--name-(?:only|status)\b|\bgit\s+diff\b/u;
const changeDetectionActions = [
  'dorny/paths-filter',
  'tj-actions/changed-files',
];

// `steps.<id>.outputs` in an expression, with either segment also in
// bracket form (`steps['<id>']['outputs']`). Only outputs carry a skip
// decision; `outcome` and `conclusion` references are failure reporting and
// cleanup.
/** @param {string} id */
const stepReferencePattern = id =>
  new RegExp(
    `\\bsteps(?:\\.${escapeRegExp(id)}(?![\\w-])|\\[\\s*(['"])${escapeRegExp(id)}\\1\\s*\\])\\s*(?:\\.\\s*outputs\\b|\\[\\s*(['"])outputs\\2\\s*\\])`,
    'u',
  );

/**
 * @param {Mapping} workflow
 * @param {string} content
 */
const collectChangeGatedSteps = (workflow, content) => {
  const findings = [];
  /** @type {Map<string, string[]>} */
  const detectorIds = new Map();
  for (const { jobId, step } of workflowSteps(workflow)) {
    const detects =
      (typeof step.run === 'string' &&
        changeDetectionRunPattern.test(stripShellComments(step.run))) ||
      changeDetectionActions.some(action => actionMatches(step, action));
    if (detects && typeof step.id === 'string') {
      detectorIds.set(jobId, [...(detectorIds.get(jobId) ?? []), step.id]);
    }
  }
  for (const { jobId, step } of workflowSteps(workflow)) {
    const condition = typeof step.if === 'string' ? step.if : '';
    const reference = (detectorIds.get(jobId) ?? [])
      .map(stepReferencePattern)
      .find(pattern => pattern.test(condition));
    if (reference !== undefined) {
      findings.push(sourceFinding(content, reference, condition));
    }
  }
  return findings;
};

// GitHub filter pattern syntax (docs: "Filter pattern cheat sheet"): `*` is
// any run of non-`/` characters, `**` any run of characters (`**/` also zero
// directories), `?` and `+` quantify the preceding character, `[...]` is a
// character class, `\` escapes the next character. Dots are ordinary
// characters, so `**` matches `.github`. Node glob differs on all of these,
// hence a direct translation.
/** @param {string} pattern */
const pathFilterRegExp = pattern => {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char === '\\' && index + 1 < pattern.length) {
      source += escapeRegExp(pattern.charAt(index + 1));
      index += 1;
    } else if (pattern.startsWith('**/', index)) {
      source += '(?:.*/)?';
      index += 2;
    } else if (char === '*') {
      const double = pattern[index + 1] === '*';
      source += double ? '.*' : '[^/]*';
      index += double ? 1 : 0;
    } else if (char === '?' || char === '+') {
      source += char;
    } else if (char === '[') {
      const close = pattern.indexOf(']', index + 1);
      source += close === -1 ? '\\[' : `[${pattern.slice(index + 1, close)}]`;
      index = close === -1 ? index : close;
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`^${source}$`, 'u');
};
/**
 * @param {string} file
 * @param {string} pattern
 */
const pathFilterMatches = (file, pattern) =>
  pathFilterRegExp(pattern).test(file);

// A trigger path filter must let an edit of the workflow itself run it, with
// GitHub's semantics: any `paths-ignore` match skips the file, and in `paths`
// the last matching pattern wins (`!` negates).
/**
 * @param {string} filter
 * @param {string[]} patterns
 * @param {string} file
 */
const filterRunsFile = (filter, patterns, file) => {
  if (filter === 'paths-ignore') {
    return !patterns.some(pattern => pathFilterMatches(file, pattern));
  }
  let included = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (pathFilterMatches(file, negated ? pattern.slice(1) : pattern)) {
      included = !negated;
    }
  }
  return included;
};

/**
 * @param {Mapping} workflow
 * @param {string} relativePath
 */
const collectSelfHidingPathFilters = (workflow, relativePath) => {
  /** @type {Array<{ event: string, filter: string }>} */
  const findings = [];
  if (!isObject(workflow.on)) {
    return findings;
  }
  for (const [event, config] of Object.entries(workflow.on)) {
    if (!isObject(config)) {
      continue;
    }
    for (const filter of ['paths', 'paths-ignore']) {
      const patterns = config[filter];
      if (
        Array.isArray(patterns) &&
        !filterRunsFile(
          filter,
          patterns.filter(pattern => typeof pattern === 'string'),
          relativePath,
        )
      ) {
        findings.push({ event, filter });
      }
    }
  }
  return findings;
};

/** @param {Mapping} workflow */
const getTriggers = workflow => {
  const triggers = workflow.on;
  if (typeof triggers === 'string') {
    return [triggers];
  }
  if (Array.isArray(triggers)) {
    return triggers.filter(trigger => typeof trigger === 'string');
  }
  return isObject(triggers) ? Object.keys(triggers) : [];
};

/** @param {Mapping} workflow */
const workflowRunConfig = workflow =>
  isObject(workflow.on) && isObject(workflow.on.workflow_run)
    ? workflow.on.workflow_run
    : undefined;

/**
 * Find `${{ inputs.* }}` / `${{ github.event.inputs.* }}` interpolations
 * inside `run:` scalars (inline or block). `env:`-routed inputs and `if:`
 * expressions are fine — only shell text is an injection vector.
 */
/** @param {string} content */
export function collectRunBlockInputInterpolations(content) {
  const { value } = parseYaml(content);
  if (value === undefined) {
    return [];
  }
  /** @type {Finding[]} */
  const findings = [];
  walkValues(value, (item, valuePath) => {
    if (
      valuePath.at(-1) === 'run' &&
      typeof item === 'string' &&
      runInputPattern.test(item)
    ) {
      findings.push(sourceFindingForValue(content, item, 'run:'));
    }
  });
  return findings;
}

/** @param {Mapping} workflow */
const collectPrivilegedTriggers = workflow =>
  getTriggers(workflow).filter(trigger =>
    privilegedTriggerNames.includes(trigger),
  );

/** @param {unknown} permission */
const permissionIsWrite = permission =>
  typeof permission === 'string' &&
  /^(?:write|write-all)$/iu.test(permission.trim());

/**
 * @param {Mapping} workflow
 * @param {string} content
 */
const collectElevatedPermissionLines = (workflow, content) => {
  /** @type {Finding[]} */
  const findings = [];
  /** @param {unknown} permissions */
  const collect = permissions => {
    if (permissionIsWrite(permissions)) {
      findings.push(
        sourceFindingForValue(content, permissions, 'permissions:'),
      );
      return;
    }
    if (!isObject(permissions)) {
      return;
    }
    for (const [scope, value] of Object.entries(permissions)) {
      if (permissionIsWrite(value)) {
        findings.push(
          sourceFinding(
            content,
            new RegExp(`${escapeRegExp(scope)}\\s*:.*(?:write)`, 'iu'),
            'permissions:',
          ),
        );
      }
    }
  };
  collect(workflow.permissions);
  if (isObject(workflow.jobs)) {
    Object.values(workflow.jobs).forEach(job => {
      if (isObject(job)) {
        collect(job.permissions);
      }
    });
  }
  return findings;
};

/** @param {unknown} value */
const isLiteralWorkflowRunBranch = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  !/[\s#!$*?[\]{}\\]/u.test(value);

/** @param {Mapping} workflow */
const hasLiteralWorkflowRunBranchRestriction = workflow => {
  const config = workflowRunConfig(workflow);
  return (
    isObject(config) &&
    Array.isArray(config.branches) &&
    config.branches.length > 0 &&
    config.branches.every(isLiteralWorkflowRunBranch)
  );
};

const secretExpressionPattern = /\$\{\{[^}]*\bsecrets\b[^}]*\}\}/u;

/**
 * @param {unknown} workflow
 * @param {string} content
 */
const collectSecretExposures = (workflow, content) => {
  /** @type {Array<Finding & { jobName: string | undefined }>} */
  const findings = [];
  walkValues(workflow, (value, valuePath) => {
    if (
      (valuePath.at(-1) === 'secrets' && value === 'inherit') ||
      (typeof value === 'string' && secretExpressionPattern.test(value))
    ) {
      findings.push({
        ...sourceFindingForValue(content, value, 'secrets:'),
        jobName:
          valuePath[0] === 'jobs' && typeof valuePath[1] === 'string'
            ? valuePath[1]
            : undefined,
      });
    }
  });
  return findings;
};

/** @param {unknown} value */
const unwrapIfExpression = value => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const expression = value.trim();
  const wrapped = expression.match(/^\$\{\{\s*(.*?)\s*\}\}$/u);
  return wrapped !== null ? wrapped[1] : expression;
};

const workflowRunSameRepositoryGuardPatterns = [
  /^github\s*\.\s*event\s*\.\s*workflow_run\s*\.\s*head_repository\s*\.\s*full_name\s*==\s*github\s*\.\s*repository$/u,
  /^github\s*\.\s*repository\s*==\s*github\s*\.\s*event\s*\.\s*workflow_run\s*\.\s*head_repository\s*\.\s*full_name$/u,
];

/** @param {Mapping} job */
const hasWorkflowRunSameRepositoryGuard = job => {
  const condition = unwrapIfExpression(job.if);
  if (condition === undefined || condition === '' || condition.includes('||')) {
    return false;
  }
  return condition
    .split('&&')
    .map(conjunct => conjunct.trim())
    .some(conjunct =>
      workflowRunSameRepositoryGuardPatterns.some(pattern =>
        pattern.test(conjunct),
      ),
    );
};

/** @param {Mapping} job */
const isJobLimitedToNonPrivilegedEvent = job => {
  const condition = unwrapIfExpression(job.if);
  if (condition === undefined || condition === '' || condition.includes('||')) {
    return false;
  }
  const conjuncts = condition.split('&&').map(conjunct => conjunct.trim());
  if (conjuncts.some(conjunct => conjunct === '')) {
    return false;
  }
  const eventNameConjuncts = conjuncts.filter(conjunct =>
    /\bgithub\s*\.\s*event_name\b/u.test(conjunct),
  );
  if (eventNameConjuncts.length === 0) {
    return false;
  }
  const eventNames = eventNameConjuncts.map(conjunct => {
    const match = conjunct.match(
      /^github\s*\.\s*event_name\s*==\s*(['"])([A-Za-z_][\w-]*)\1$/u,
    );
    return match?.[2];
  });
  return (
    eventNames.every(Boolean) &&
    eventNames[0] !== undefined &&
    new Set(eventNames).size === 1 &&
    !privilegedTriggerNames.includes(eventNames[0])
  );
};

/**
 * @param {{ jobName: string | undefined }} exposure
 * @param {Workflow} workflow
 */
const isSecretReachableOnPrivilegedPath = (exposure, workflow) => {
  const job =
    exposure.jobName === undefined || exposure.jobName === ''
      ? undefined
      : workflow.jobs?.[exposure.jobName];
  return job === undefined || !isJobLimitedToNonPrivilegedEvent(job);
};

/** @param {unknown} value */
const getExpression = value => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const match = value.match(/^\s*\$\{\{\s*([^}]+?)\s*\}\}\s*$/u);
  return match?.[1];
};

/** @param {unknown} value */
const getEnvironmentReference = value => {
  const expression = getExpression(value);
  return expression?.match(/^env\s*\.\s*([A-Za-z_][\w-]*)$/u)?.[1];
};

/**
 * @param {string} name
 * @param {Mapping} step
 * @param {Mapping} job
 * @param {Mapping} workflow
 */
const envValue = (name, step, job, workflow) => {
  for (const env of [step.env, job.env, workflow.env]) {
    if (
      isObject(env) &&
      Object.hasOwn(env, name) &&
      typeof env[name] === 'string'
    ) {
      return env[name];
    }
  }
  return undefined;
};

/**
 * @param {string} ref
 * @param {Mapping} step
 * @param {Mapping} job
 * @param {Mapping} workflow
 */
const resolveCheckoutRef = (ref, step, job, workflow) => {
  const name = getEnvironmentReference(ref);
  if (name === undefined || name === '') {
    return { value: ref, viaEnvironment: false };
  }
  const value = envValue(name, step, job, workflow);
  return { value, viaEnvironment: true };
};

/** @param {unknown} value */
const isFullSha = value =>
  typeof value === 'string' && shaPattern.test(value.trim());

/** @param {unknown} value */
const isExactWorkflowRunHeadSha = value =>
  typeof value === 'string' && exactWorkflowRunHeadShaRefPattern.test(value);

/** @param {unknown} uses */
const isCheckoutAction = uses =>
  typeof uses === 'string' &&
  uses.toLowerCase().startsWith('actions/checkout@');

/** @param {unknown} uses */
const isLocalReusableWorkflow = uses =>
  typeof uses === 'string' &&
  /^\.\/\.github\/workflows\/[^\s]+\.ya?ml$/iu.test(uses.trim());

/**
 * @param {Mapping} workflow
 * @param {string} content
 */
const collectLocalReusableWorkflowDelegations = (workflow, content) => {
  if (!isObject(workflow.jobs)) {
    return [];
  }
  return Object.values(workflow.jobs).flatMap(job =>
    isObject(job) && isLocalReusableWorkflow(job.uses)
      ? [sourceFindingForValue(content, job.uses, 'uses:')]
      : [],
  );
};

/**
 * @param {Mapping} workflow
 * @param {string} content
 * @param {boolean} hasTrustedWorkflowRunHeadShaPolicy
 */
const collectUntrustedCheckoutRefs = (
  workflow,
  content,
  hasTrustedWorkflowRunHeadShaPolicy,
) => {
  /** @type {Finding[]} */
  const findings = [];
  if (!isObject(workflow.jobs)) {
    return findings;
  }
  for (const job of Object.values(workflow.jobs)) {
    if (!isObject(job) || !Array.isArray(job.steps)) {
      continue;
    }
    for (const step of job.steps) {
      if (
        !isObject(step) ||
        typeof step.uses !== 'string' ||
        !isCheckoutAction(step.uses) ||
        !isObject(step.with) ||
        !Object.hasOwn(step.with, 'ref')
      ) {
        continue;
      }
      if (typeof step.with.ref !== 'string') {
        findings.push(sourceFindingForValue(content, step.with.ref, 'ref:'));
        continue;
      }
      const resolved = resolveCheckoutRef(step.with.ref, step, job, workflow);
      if (
        isFullSha(resolved.value) ||
        (hasTrustedWorkflowRunHeadShaPolicy &&
          hasWorkflowRunSameRepositoryGuard(job) &&
          isExactWorkflowRunHeadSha(resolved.value))
      ) {
        continue;
      }
      findings.push(sourceFindingForValue(content, step.with.ref, 'ref:'));
    }
  }
  return findings;
};

/** @type {Array<{label: string, test: (workflow: Workflow) => boolean}>} */
const requiredSensitiveChecks = [
  {
    label: 'permissions: contents: read',
    test: workflow => mapping(workflow.permissions)?.contents === 'read',
  },
  {
    label: 'persist-credentials: false',
    test: workflow =>
      workflowSteps(workflow).some(
        ({ step }) =>
          isCheckoutAction(step.uses) &&
          mapping(step.with)?.['persist-credentials'] === false,
      ),
  },
  {
    label: 'timeout-minutes:',
    test: workflow =>
      Object.values(workflow.jobs ?? {}).some(
        job =>
          isObject(job) &&
          typeof job['timeout-minutes'] === 'number' &&
          Number.isInteger(job['timeout-minutes']) &&
          job['timeout-minutes'] > 0,
      ),
  },
  {
    // Accept either egress mode: `block` is the stronger posture and must
    // never fail the gate.
    label: 'egress-policy: audit|block',
    test: workflow =>
      workflowSteps(workflow).some(
        ({ step }) =>
          actionMatches(step, 'step-security/harden-runner') &&
          ['audit', 'block'].some(
            mode => mode === mapping(step.with)?.['egress-policy'],
          ),
      ),
  },
];

/**
 * @param {Workflow} workflow
 * @param {string} relativePath
 */
function collectNativeArtifactWorkflowErrors(workflow, relativePath) {
  const support = relativePath === '.github/workflows/support-artifacts.yml';
  if (
    !support &&
    relativePath !== '.github/workflows/native-renderer-artifacts.yml'
  )
    return [];
  const writer = support ? 'publish' : 'release';
  /** @type {string[]} */
  const errors = [];
  /** @param {string} reason */
  const fail = reason =>
    errors.push(
      `${relativePath} ${support ? 'support' : 'native'} artifact workflow ${reason}`,
    );
  /**
   * @param {unknown} value
   * @param {string[]} keys
   * @returns {value is Mapping}
   */
  const sameKeys = (value, keys) =>
    isObject(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify([...keys].sort());
  /** @param {unknown} value @param {string} contents */
  const permissions = (value, contents) =>
    isObject(value) &&
    sameKeys(value, ['actions', 'contents']) &&
    value['actions'] === 'read' &&
    value['contents'] === contents;
  /** @param {Mapping} job */
  const needs = job =>
    job.needs === undefined
      ? []
      : (Array.isArray(job.needs) ? [...job.needs] : [job.needs]).sort();
  if (
    !sameKeys(workflow.on, ['workflow_dispatch']) ||
    !permissions(workflow.permissions, 'read') ||
    mapping(workflow.concurrency)?.['cancel-in-progress'] !== false
  )
    fail('must be a read-only, non-cancelling manual dispatch');
  const dispatch = workflowDispatch(workflow);
  const dispatchInputs = mapping(dispatch?.inputs);
  const manifest = mapping(dispatchInputs?.['native_manifest']);
  if (
    support &&
    (!sameKeys(dispatch, ['inputs']) ||
      !sameKeys(dispatchInputs, ['native_manifest']) ||
      !sameKeys(manifest, ['description', 'required', 'type']) ||
      manifest?.required !== true ||
      manifest?.type !== 'string')
  )
    fail('must require the exact native_manifest dispatch input');
  if (!support) {
    const octane = mapping(dispatchInputs?.['octane_candidate']);
    if (
      !sameKeys(dispatch, ['inputs']) ||
      !sameKeys(dispatchInputs, ['octane_candidate']) ||
      octane?.type !== 'choice' ||
      octane.required !== true ||
      octane.default !== 'octane-0.20.0' ||
      JSON.stringify(octane.options) !== '["octane-0.20.0"]'
    )
      fail('must select the exact active Octane cohort at dispatch');
  }
  const jobs = workflow.jobs ?? {};
  const expectedJobs = ['produce', 'qualify', writer];
  if (!sameKeys(jobs, expectedJobs))
    fail(
      support
        ? `must have exactly these jobs: ${expectedJobs.join(', ')}`
        : `must have exactly produce, qualify and ${writer} jobs`,
    );
  const guard =
    "github.repository == 'ultramodernjs/ultramodern.js' && github.repository_id == '1151231350' && github.ref == 'refs/heads/main-ultramodern' && github.actor == 'BleedingDev' && github.triggering_actor == 'BleedingDev'";
  if (String(jobs['produce']?.if).replace(/\s+/gu, ' ').trim() !== guard)
    fail('must restrict production to the canonical branch and release actor');
  /** @type {Array<[string, string[], string]>} */
  const phases = [
    ['produce', [], 'produce'],
    ['qualify', ['produce'], 'qualify'],
    [writer, ['produce', 'qualify'], 'publish'],
  ];
  for (const [id, expectedNeeds, phase] of phases) {
    const job = jobs[id];
    if (
      !isObject(job) ||
      JSON.stringify(needs(job)) !== JSON.stringify(expectedNeeds) ||
      !permissions(job.permissions, id === writer ? 'write' : 'read') ||
      Object.hasOwn(job, 'continue-on-error') ||
      (id !== 'produce' && job.if !== undefined) ||
      typeof job['timeout-minutes'] !== 'number' ||
      !Number.isInteger(job['timeout-minutes']) ||
      job['timeout-minutes'] < 1 ||
      job['timeout-minutes'] > 90
    ) {
      fail(
        `${id} must preserve its exact successful prerequisites and permissions`,
      );
      continue;
    }
    const jobSteps = job.steps ?? [];
    const nodeSetup = jobSteps.filter(step =>
      actionMatches(step, 'actions/setup-node'),
    );
    if (
      !exactlyOne(nodeSetup) ||
      !sameKeys(nodeSetup[0].with, ['node-version']) ||
      nodeSetup[0].with['node-version'] !== '26.15.1' ||
      nodeSetup[0].if !== undefined ||
      nodeSetup[0]['continue-on-error'] !== undefined
    )
      fail(`${id} must select the exact owning Node without root pins`);
    const prefix =
      id === writer
        ? support
          ? 'set -euo pipefail\nnode scripts/ci/assert-trunk-checks.mjs\n'
          : ''
        : support
          ? [
              ...(id === 'qualify'
                ? [
                    'SUPPORT_REACT_CORE_ARCHIVE="$(mise exec node@26.15.1 -- node scripts/ultramodern-support-artifacts/prepare-react-core.mjs "$NATIVE_MANIFEST_URL")"',
                    'export SUPPORT_REACT_CORE_ARCHIVE',
                  ]
                : []),
              'SUPPORT_PNPM_BINARY="$(mise which pnpm --tool pnpm@12.31.0)"',
              'export SUPPORT_PNPM_BINARY',
              'mise exec node@26.15.1 -- ',
            ].join('\n')
          : [
              'NATIVE_ROUTER_PNPM="$(mise which pnpm --tool pnpm@11.21.0)"',
              'NATIVE_RUNTIME_PNPM="$(mise which pnpm --tool pnpm@12.31.0)"',
              'export NATIVE_ROUTER_PNPM NATIVE_RUNTIME_PNPM',
              'mise exec node@26.15.1 -- ',
            ].join('\n');
    const entry = support
      ? 'scripts/ultramodern-support-artifacts/main.mjs'
      : 'scripts/ultramodern-renderers/native-artifacts/main.mjs';
    const command = `${prefix}node ${entry} ${phase} "$RUNNER_TEMP/${support ? 'support' : 'native'}-artifacts"`;
    const steps = jobSteps.filter(step =>
      String(step.run ?? '').includes(entry),
    );
    if (
      !exactlyOne(steps) ||
      String(steps[0].run).trim() !== command ||
      steps[0].if !== undefined ||
      steps[0]['continue-on-error'] !== undefined ||
      steps[0].background !== undefined
    )
      fail(
        `${id} must execute its mandatory exact qualification or publication command`,
      );
    if (support) {
      const publication = id === writer ? steps[0] : undefined;
      if (
        (id === writer &&
          (!sameKeys(publication, ['name', 'run', 'env']) ||
            !sameKeys(publication.env, ['GH_TOKEN']) ||
            publication.env['GH_TOKEN'] !== '${{ github.token }}')) ||
        Object.hasOwn(workflow.env ?? {}, 'GH_TOKEN') ||
        Object.hasOwn(job.env ?? {}, 'GH_TOKEN') ||
        jobSteps.some(
          step =>
            step !== publication && Object.hasOwn(step.env ?? {}, 'GH_TOKEN'),
        )
      )
        fail(
          'publish must scope the GitHub token to the exact trunk gate and publisher step',
        );
    }
    if (
      support &&
      id === 'qualify' &&
      (!sameKeys(steps[0]?.env, ['NATIVE_MANIFEST_URL']) ||
        steps[0]?.env['NATIVE_MANIFEST_URL'] !==
          '${{ inputs.native_manifest }}')
    )
      fail('qualify must authenticate only the explicit native_manifest input');
    if (
      support &&
      id !== 'qualify' &&
      JSON.stringify(job).includes('SUPPORT_REACT_CORE_ARCHIVE')
    )
      fail(`${id} must not receive the packed React core archive`);
    if (
      !support &&
      mapping(steps[0]?.env)?.['NATIVE_OCTANE_CANDIDATE'] !==
        `\${{ inputs.octane_candidate }}`
    )
      fail(`${id} must use the exact Octane candidate selected at dispatch`);
    if (id !== writer) {
      const installer = jobSteps.filter(step =>
        actionMatches(step, 'jdx/mise-action'),
      );
      const installOptions = mapping(installer[0]?.with);
      if (
        !exactlyOne(installer) ||
        installOptions?.['install_args'] !==
          (support
            ? 'node@26.15.1 pnpm@12.31.0'
            : 'node@26.15.1 pnpm@11.21.0 pnpm@12.31.0') ||
        installOptions?.version !== '2026.11.8' ||
        installOptions?.['cache'] !== false ||
        installOptions?.['cache_save'] !== false ||
        installer[0].if !== undefined ||
        installer[0]['continue-on-error'] !== undefined ||
        steps[0] === undefined ||
        jobSteps.indexOf(installer[0]) >= jobSteps.indexOf(steps[0])
      )
        fail(
          `${id} must install its exact owning-build toolchain before qualification`,
        );
    }
    const checkout = jobSteps.filter(step => isCheckoutAction(step.uses));
    const checkoutOptions = mapping(checkout[0]?.with);
    if (
      !exactlyOne(checkout) ||
      checkoutOptions?.ref !== '${{ github.sha }}' ||
      checkoutOptions?.['persist-credentials'] !== false
    )
      fail(
        `${id} must check out only the exact dispatch source without credentials`,
      );
  }
  return errors;
}

/**
 * @param {string} relativePath
 * @param {string} content
 * @param {{ allowlist?: typeof ALLOWLIST, sensitive?: boolean, rootDir?: string, trackedFiles?: ReturnType<typeof listTrackedFiles> }} [options]
 */
export function validateWorkflowContent(relativePath, content, options = {}) {
  const allowlist = options.allowlist ?? ALLOWLIST;
  const sensitive =
    options.sensitive ?? sensitiveWorkflowPaths.has(relativePath);
  const parsed = parseWorkflow(content);
  if (parsed.workflow === undefined) {
    const line =
      parsed.error instanceof yaml.YAMLException
        ? parsed.error.mark?.line
        : undefined;
    const location =
      line !== undefined && Number.isInteger(line) ? `:${line + 1}` : '';
    return [
      `${relativePath}${location} must contain valid workflow YAML: ${parsed.error.message}`,
    ];
  }
  const workflow = parsed.workflow;
  const privilegedTriggers = collectPrivilegedTriggers(workflow);
  /** @type {string[]} */
  const errors = [];
  /**
   * @param {string} rule
   * @param {string} message
   */
  const push = (rule, message) => {
    if (!isAllowed(allowlist, relativePath, rule, message)) {
      errors.push(message);
    }
  };

  if (getTriggers(workflow).includes('pull_request_target')) {
    push(
      'pull-request-target',
      `${relativePath} must not use pull_request_target`,
    );
  }
  if (privilegedTriggers.length > 0) {
    const triggerList = privilegedTriggers.join(', ');
    const elevatedPermissions = collectElevatedPermissionLines(
      workflow,
      content,
    );
    const reachableSecretExposures = collectSecretExposures(
      workflow,
      content,
    ).filter(exposure => isSecretReachableOnPrivilegedPath(exposure, workflow));
    for (const finding of elevatedPermissions) {
      push(
        'privileged-trigger-permissions',
        `${relativePath}:${finding.line} must not grant write permissions with privileged trigger (${triggerList}): ${finding.text}`,
      );
    }
    for (const finding of reachableSecretExposures) {
      push(
        'privileged-trigger-secrets',
        `${relativePath}:${finding.line} must not expose secrets with privileged trigger (${triggerList}): ${finding.text}`,
      );
    }
    const hasTrustedWorkflowRunHeadShaPolicy =
      privilegedTriggers.length === 1 &&
      privilegedTriggers[0] === 'workflow_run' &&
      hasLiteralWorkflowRunBranchRestriction(workflow) &&
      elevatedPermissions.length === 0 &&
      reachableSecretExposures.length === 0;
    for (const finding of collectLocalReusableWorkflowDelegations(
      workflow,
      content,
    )) {
      push(
        'privileged-trigger-local-reusable-workflow',
        `${relativePath}:${finding.line} must not delegate a privileged workflow to a local reusable workflow: ${finding.text}`,
      );
    }
    for (const finding of collectUntrustedCheckoutRefs(
      workflow,
      content,
      hasTrustedWorkflowRunHeadShaPolicy,
    )) {
      push(
        'privileged-trigger-checkout-ref',
        `${relativePath}:${finding.line} must not checkout untrusted event refs with privileged trigger (${triggerList}): ${finding.text}`,
      );
    }
  }
  if (/\b(?:NPM_TOKEN|NODE_AUTH_TOKEN)\b/.test(content)) {
    push(
      'npm-token',
      `${relativePath} must not reference npm token environment variables`,
    );
  }

  for (const { action, ref } of collectActionUses(workflow)) {
    if (action.startsWith('./')) {
      continue;
    }
    if (!shaPattern.test(ref)) {
      push(
        'sha-pinned-actions',
        `${relativePath} must pin ${action}@${ref} to a full commit SHA`,
      );
    }
  }

  if (!Object.hasOwn(workflow, 'permissions')) {
    push(
      'permissions-block',
      `${relativePath} must declare a top-level permissions block`,
    );
  }

  for (const finding of collectRunBlockInputInterpolations(content)) {
    push(
      'run-input-interpolation',
      `${relativePath}:${finding.line} must not interpolate workflow inputs into run blocks (route through env): ${finding.text}`,
    );
  }

  for (const finding of [
    ...collectSkipGateFindings(workflow, content),
    ...collectChangeGatedSteps(workflow, content),
  ]) {
    push(
      'skip-ci-gate',
      `${relativePath}:${finding.line} must not gate jobs on a runtime skip-CI diff; skip docs-only changes with a trigger paths-ignore instead: ${finding.text}`,
    );
  }
  if (relativePath.startsWith('.github/workflows/')) {
    for (const { event, filter } of collectSelfHidingPathFilters(
      workflow,
      relativePath,
    )) {
      push(
        'workflow-path-filter',
        `${relativePath} on.${event}.${filter} must match ${relativePath} itself; a workflow edit has to run the checks it changes`,
      );
    }
  }

  for (const message of collectReceiptRunIdentityErrors(
    workflow,
    relativePath,
  )) {
    push('receipt-run-identity', message);
  }
  if (relativePath.startsWith('.github/workflows/')) {
    for (const message of collectBareJobImportErrors(
      workflow,
      relativePath,
      options,
    )) {
      push('bare-job-import-closure', message);
    }
  }
  for (const message of collectCachePathErrors(workflow, relativePath)) {
    push('normalized-cache-path', message);
  }
  for (const message of collectEnvRunnerContextErrors(workflow, relativePath)) {
    push('env-runner-context', message);
  }
  for (const message of collectPublishOutcomeErrors(workflow, relativePath)) {
    push('publish-outcome-contract', message);
  }
  for (const message of collectReleaseAcceptanceErrors(
    workflow,
    relativePath,
  )) {
    push('release-acceptance-contract', message);
  }
  for (const message of collectActionsWriteErrors(workflow, relativePath)) {
    push('actions-write-dispatch', message);
  }
  for (const message of collectIntegrationGateErrors(workflow, relativePath)) {
    push('integration-gate', message);
  }
  for (const message of collectBleedingdevPublishStructureErrors(
    workflow,
    relativePath,
  )) {
    push('bleedingdev-publish-structure', message);
  }
  for (const message of collectNativeArtifactWorkflowErrors(
    workflow,
    relativePath,
  )) {
    push('native-artifact-structure', message);
  }
  if (sensitive) {
    for (const finding of collectTestFilterFindings(workflow, content)) {
      push(
        'release-test-filter',
        `${relativePath}:${finding.line} must not filter node:test cases in a release gate; fix or delete the failing test instead: ${finding.text}`,
      );
    }
    for (const check of requiredSensitiveChecks) {
      if (!check.test(workflow)) {
        push(
          'sensitive-hardening',
          `${relativePath} must include ${check.label}`,
        );
      }
    }

    if (relativePath.includes('publish')) {
      const oidcJobs = Object.values(workflow.jobs ?? {}).filter(
        job =>
          isObject(job) && mapping(job.permissions)?.['id-token'] === 'write',
      );
      if (oidcJobs.length === 0) {
        push(
          'trusted-publishing',
          `${relativePath} must grant id-token: write for trusted publishing`,
        );
      }
      if (!oidcJobs.some(job => job.environment === 'npm-publish')) {
        push(
          'trusted-publishing',
          `${relativePath} must publish through the npm-publish environment`,
        );
      }
    }
  }

  return errors;
}

/**
 * The repo-level renovate config must keep the fork's exact-pin lattice out
 * of the grouped weekly PR; each of these packages has a pinned twin
 * (pnpm patches, workspace overrides, create versions.ts, release gates)
 * that must move in lockstep.
 */
const requiredPinLatticeCarveOuts = [
  '@module-federation/**',
  '@tanstack/**',
  'react-router',
];

/**
 * @param {string} relativePath
 * @param {{ dependencyDashboard?: unknown, extends?: string[], packageRules?: Array<{ dependencyDashboardApproval?: unknown, matchUpdateTypes?: string[], matchPackageNames?: string[] }> }} config
 * @param {{ requirePinLatticeCarveOuts?: boolean }} [options]
 */
export function validateRenovateConfigObject(
  relativePath,
  config,
  options = {},
) {
  const errors = [];
  if (config.dependencyDashboard !== true) {
    errors.push(`${relativePath} must enable dependencyDashboard`);
  }
  if (config.extends?.includes('helpers:pinGitHubActionDigests') !== true) {
    errors.push(
      `${relativePath} must pin GitHub Action digests through Renovate`,
    );
  }
  if (
    config.packageRules?.some(
      rule =>
        rule.dependencyDashboardApproval === true &&
        rule.matchUpdateTypes?.includes('major') === true,
    ) !== true
  ) {
    errors.push(
      `${relativePath} must require dashboard approval for major updates`,
    );
  }
  if (options.requirePinLatticeCarveOuts === true) {
    for (const packageName of requiredPinLatticeCarveOuts) {
      if (
        config.packageRules?.some(
          rule =>
            rule.dependencyDashboardApproval === true &&
            rule.matchPackageNames?.includes(packageName) === true,
        ) !== true
      ) {
        errors.push(
          `${relativePath} must carve ${packageName} out of grouped updates (exact-pin lattice; see pnpm-workspace.yaml patches/overrides)`,
        );
      }
    }
  }
  return errors;
}

/**
 * @param {string} rootDir
 * @param {string} relativePath
 * @param {{ requirePinLatticeCarveOuts: boolean }} options
 */
function validateRenovateConfigFile(rootDir, relativePath, options) {
  const absolutePath = path.join(rootDir, relativePath);
  if (!fs.existsSync(absolutePath)) {
    return [`Missing ${relativePath}`];
  }
  const config = JSON.parse(fs.readFileSync(absolutePath, 'utf-8'));
  return validateRenovateConfigObject(relativePath, config, options);
}

export function validateRepository(rootDir = repoRoot) {
  const trackedFiles = listTrackedFiles(rootDir);
  const workflowErrors = collectWorkflowFiles(rootDir).flatMap(relativePath =>
    validateWorkflowContent(
      relativePath,
      fs.readFileSync(path.join(rootDir, relativePath), 'utf-8'),
      { rootDir, trackedFiles },
    ),
  );
  const renovateErrors = [
    ...validateRenovateConfigFile(rootDir, '.github/renovate.json', {
      requirePinLatticeCarveOuts: true,
    }),
    ...validateRenovateConfigFile(
      rootDir,
      'packages/toolkit/ultramodern-create/template-workspace/.github/renovate.json',
      { requirePinLatticeCarveOuts: false },
    ),
  ];
  return [
    ...workflowErrors,
    ...renovateErrors,
    ...validateTractorBaselinePin(rootDir),
  ];
}

export function validateTractorBaselinePin(rootDir = repoRoot) {
  const absolutePath = path.join(rootDir, tractorBaselinePinPath);
  const content = fs.existsSync(absolutePath)
    ? fs.readFileSync(absolutePath, 'utf-8')
    : '';
  return /^[a-f0-9]{40}\n$/u.test(content)
    ? []
    : [
        `${tractorBaselinePinPath} must hold exactly one immutable Tractor commit SHA and a trailing newline`,
      ];
}

function main() {
  const errors = validateRepository();
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(error);
    }
    process.exitCode = 1;
    return;
  }
  console.log('GitHub workflow security validation passed');
}

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
