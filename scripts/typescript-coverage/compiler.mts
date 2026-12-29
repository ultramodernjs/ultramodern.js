import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { API, formatDiagnostics } from 'tsrs/sync';
import { type Project, semanticOptions } from './projects.mts';

export type Finding = {
  file: string;
  line: number;
  column: number;
  code: number;
  severity: string;
  message: string;
  supplemental?: boolean;
};

const root = process.cwd();
function local(path: string) {
  return relative(root, path).split(sep).join('/');
}

export function parseOutput(
  text: string,
  status: number | null,
  config: string,
  name: string,
) {
  const diagnostics: Finding[] = [];
  const files = new Set<string>();
  const stable = text
    .replaceAll(`${root}/`, '')
    .replaceAll(local(config), name)
    .replaceAll(basename(config), name);
  for (const line of stable.split(/\r?\n/u)) {
    const match =
      /^(?:(.+)\((\d+),(\d+)\): )?(error|warning|message|suggestion) TS(\d+): (.*)$/u.exec(
        line,
      );
    if (match !== null) {
      const [, file, row, column, severity, code, message] = match;
      diagnostics.push({
        file: file ?? '<project>',
        line: Number(row ?? 0),
        column: Number(column ?? 0),
        severity: severity!,
        code: Number(code),
        message: message!,
      });
    } else if (/^\s/u.test(line)) {
      const previous = diagnostics.at(-1);
      if (previous !== undefined) previous.message += `\n${line}`;
    } else if (/\.[cm]?[jt]sx?$/iu.test(line)) {
      files.add(line);
    } else if (/\b(?:error|warning) TS\d+/u.test(line))
      throw new Error(`Unknown diagnostic in ${name}: ${line}`);
  }
  if (
    status === null ||
    ![0, 1, 2].includes(status) ||
    (status !== 0 &&
      !diagnostics.some(
        d => d.severity === 'error' || d.severity === 'warning',
      )) ||
    (files.size === 0 && diagnostics.length === 0)
  ) {
    throw new Error(
      `${name}: unexpected compiler exit ${status}: ${text.slice(0, 1000)}`,
    );
  }
  return { diagnostics, files };
}

// Shared imports can appear in more than one program. Count an exact finding
// as many times as it occurs in a single program, not once per importer.
export function mergeFindings(programs: Finding[][]) {
  const occurrences = new Map<string, Finding[]>();
  for (const program of programs) {
    const groups = Map.groupBy(program, d =>
      JSON.stringify([d.file, d.line, d.column, d.severity, d.code, d.message]),
    );
    for (const [key, rows] of groups) {
      // Match primary occurrences first, regardless of report order.
      rows.sort(
        (a, b) =>
          Number(a.supplemental === true) - Number(b.supplemental === true),
      );
      const kept = occurrences.get(key) ?? [];
      for (const [index, row] of rows.entries()) {
        if (index >= kept.length || kept[index]?.supplemental === true)
          kept[index] = row;
      }
      occurrences.set(key, kept);
    }
  }
  return [...occurrences.values()].flat();
}

// Keep the command identical across the two revisions. Never point several
// parallel projects at the tsbuildinfo used by the package build.
export async function compile(
  project: Project,
  executable: string,
  cache: string,
  index: number,
) {
  if (project.roots !== undefined && project.programs === undefined)
    return runCompiler(project, executable, cache, String(index));
  const results = [];
  const programs = project.programs ?? [project.config];
  const { roots, ...context } = project;
  if (roots !== undefined) {
    const assigned = new Set(programs.flatMap(config => config.files ?? []));
    for (const root of roots)
      if (!assigned.has(root))
        throw new Error(`${project.name} omitted sweep root: ${root}`);
  }
  for (const [part, config] of programs.entries()) {
    const id = `${index}-${part}`;
    const result = await runCompiler(
      { ...context, config },
      executable,
      cache,
      id,
    );
    const options = semanticOptions(
      project.authoredOptions,
      result.diagnostics,
    );
    if (options !== undefined) {
      const extra = await runCompiler(
        {
          ...context,
          config: {
            ...config,
            compilerOptions: { ...config.compilerOptions, ...options },
          },
        },
        executable,
        cache,
        `${id}-semantic`,
      );
      // A supplementary pass cannot replace the original failing status or
      // mask a config error. Keep every occurrence missing from the first pass.
      result.diagnostics = mergeFindings([
        result.diagnostics,
        extra.diagnostics.map(d => ({ ...d, supplemental: true })),
      ]);
      for (const file of extra.files) result.files.add(file);
      result.ms += extra.ms;
    }
    if (project.programs !== undefined) {
      const missing = config.files?.filter(
        file => !result.files.has(local(file)),
      );
      if (missing === undefined || missing.length > 0)
        throw new Error(
          `${project.name} omitted fixture inputs: ${missing?.slice(0, 10).join(', ')}`,
        );
    }
    results.push(result);
  }
  const first = results[0];
  if (first === undefined) throw new Error(`No programs for ${project.name}`);
  if (results.length === 1) return first;
  return {
    name: project.name,
    files: new Set(results.flatMap(result => [...result.files])),
    diagnostics: mergeFindings(results.map(result => result.diagnostics)),
    status: results.find(result => result.status !== 0)?.status ?? 0,
    ms: results.reduce((sum, result) => sum + result.ms, 0),
  };
}

// A missing explicit input stops the CLI after it lists the other files.
// Ask the same compiler for their diagnostics without dropping the missing
// input, changing the project options or replacing the original failure.
function checkListedFiles(
  result: ReturnType<typeof parseOutput>,
  executable: string,
  overlay: string,
  name: string,
) {
  const api = new API({ tsserverPath: executable, cwd: root });
  try {
    const snapshot = api.createSnapshot({ openProjects: [overlay] });
    const program = snapshot.getConfiguredProject(overlay)?.program;
    if (program === undefined) throw new Error(`Missing program for ${name}`);
    const files = new Set(
      program.getSourceFileNames().map(file => resolve(file)),
    );
    for (const file of result.files)
      if (!files.delete(resolve(file)))
        throw new Error(`${name} did not check ${file}`);
    for (const file of files) result.files.add(local(file));
    const phases = [
      program.getSyntacticDiagnostics(),
      program.getBindDiagnostics(),
      program.getSemanticDiagnostics(),
    ];
    const findings = [result.diagnostics];
    for (const phase of phases) {
      if (phase.length === 0) continue;
      const text = formatDiagnostics(phase, {
        getCurrentDirectory: () => root,
        getCanonicalFileName: file => file,
        getNewLine: () => '\n',
      });
      const { diagnostics } = parseOutput(text, 0, overlay, name);
      if (diagnostics.length !== phase.length)
        throw new Error(`Unparsed source diagnostics for ${name}`);
      findings.push(diagnostics.map(d => ({ ...d, supplemental: true })));
    }
    result.diagnostics = mergeFindings(findings);
  } finally {
    api.close();
  }
}

async function runCompiler(
  project: Project,
  executable: string,
  cache: string,
  index: string,
) {
  const { directory, config, name } = project;
  const overlay = resolve(
    directory,
    `.type-coverage-${process.pid}-${index}.json`,
  );
  writeFileSync(overlay, JSON.stringify(config), { flag: 'wx' });
  const start = performance.now();
  try {
    const child = spawn(
      executable,
      [
        '--noEmit',
        '--pretty',
        'false',
        '--listFiles',
        '--checkers',
        '2',
        '--incremental',
        '--tsBuildInfoFile',
        join(cache, `${index}.tsbuildinfo`),
        '-p',
        overlay,
      ],
      {
        env: {
          ...process.env,
          TSRS_FAST: '1',
          GOMAXPROCS: '2',
          RAYON_NUM_THREADS: '2',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 180_000,
        killSignal: 'SIGKILL',
      },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    await once(child, 'close');
    const status = child.exitCode;
    const errors = Buffer.concat(stderr).toString().trim();
    if (errors.length > 0) throw new Error(`${name}: ${errors.slice(0, 1500)}`);
    const result = parseOutput(
      Buffer.concat(stdout).toString(),
      status,
      overlay,
      name,
    );
    if (result.diagnostics.some(d => d.code === 6053))
      checkListedFiles(result, executable, overlay, name);
    const skipped = project.roots?.filter(file => !result.files.has(file));
    if (skipped !== undefined && skipped.length > 0)
      throw new Error(
        `${name} skipped ${skipped.length} roots: ${skipped.slice(0, 10).join(', ')}`,
      );
    return {
      ...result,
      name,
      status,
      ms: Math.round(performance.now() - start),
    };
  } finally {
    rmSync(overlay, { force: true });
  }
}

export function probe(
  file: string,
  source: string,
  id: number,
  helper: string,
) {
  const marker = `__MissingAuditType_${id}`;
  const js = /\.[cm]?jsx?$/iu.test(file);
  const declaration = /\.d\.[cm]?ts$/iu.test(file);
  const line = source.split(/\r\n?|\n|\u2028|\u2029/u).length + 1;
  const missing = js
    ? `/** @type {${marker}} */\nconst __audit_${id} = 0;`
    : `type __AuditProof_${id} = ${marker};`;
  const fx = declaration
    ? ''
    : `\nimport { auditLog as __fx${id} } from ${JSON.stringify(helper)};\n__fx${id}("unhandled");\nexport const __kept${id} = __fx${id}("returned");`;
  return {
    contents: `${source}\n${missing}${fx}\n`,
    marker,
    line,
    effectLine: declaration ? null : line + (js ? 3 : 2),
  };
}

export function verifyProbe(
  proof: ReturnType<typeof probe>,
  diagnostics: Finding[],
) {
  const type = diagnostics.some(
    d =>
      d.code === 2304 &&
      d.severity === 'error' &&
      d.line === proof.line &&
      d.message.includes(`'${proof.marker}'`),
  );
  const effect =
    proof.effectLine === null ||
    (diagnostics.some(
      d =>
        d.code === 377001 &&
        d.severity === 'error' &&
        d.line === proof.effectLine,
    ) &&
      !diagnostics.some(
        d => d.code === 377001 && d.line === Number(proof.effectLine) + 1,
      ));
  return { type, effect };
}

export async function withEffectProbe<T>(run: (helper: string) => Promise<T>) {
  const dir = mkdtempSync(resolve('packages/server/bff-effect/.coverage-'));
  const helper = join(dir, 'helper.ts');
  try {
    writeFileSync(helper, 'export { log as auditLog } from "effect/Effect";\n');
    return await run(helper);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Sibling copies retain the package boundary, source directives, relative
// imports and JSX environment. Compile them with their own real sweep options
// and ambient types, never a synthetic permissive project.
export async function proveSources(
  project: Project,
  executable: string,
  cache: string,
  index: number,
  helper: string,
) {
  if (project.roots === undefined || project.config.files === undefined)
    throw new Error('Expected an all-source sweep');
  const copies = new Map<
    string,
    { source: string; proof: ReturnType<typeof probe> }
  >();
  const roots = new Set(project.roots);
  const replacements = new Map<string, string>();
  try {
    const files = project.config.files.map(source => {
      if (!roots.has(source)) return source;
      const id = copies.size;
      const file = local(
        join(
          dirname(source),
          `.proof-${process.pid}-${id}-${basename(source)}`,
        ),
      );
      const specifier = relative(dirname(source), helper).split(sep).join('/');
      const proof = probe(
        source,
        readFileSync(source, 'utf8'),
        id,
        specifier.startsWith('../') ? specifier : `./${specifier}`,
      );
      writeFileSync(file, proof.contents, { flag: 'wx' });
      copies.set(file, { source, proof });
      replacements.set(source, file);
      return file;
    });
    if (copies.size !== roots.size)
      throw new Error(`Missing probes in ${project.name}`);
    const task: Project = {
      ...project,
      name: `proof/${project.name}`,
      config: { ...project.config, files },
      roots: [...copies.keys()],
    };
    if (project.programs !== undefined)
      task.programs = project.programs.map(config => {
        if (config.files === undefined)
          throw new Error(`Missing sweep inputs in ${project.name}`);
        return {
          ...config,
          files: config.files.map(f => replacements.get(f) ?? f),
        };
      });
    const { diagnostics } = await compile(task, executable, cache, -index - 1);
    const byFile = Map.groupBy(diagnostics, d => d.file);
    return [...copies].map(([file, { source, proof }]) => {
      const result = verifyProbe(proof, byFile.get(file) ?? []);
      return {
        source,
        type: result.type,
        effect: proof.effectLine === null ? null : result.effect,
      };
    });
  } finally {
    for (const file of copies.keys()) rmSync(file, { force: true });
  }
}
