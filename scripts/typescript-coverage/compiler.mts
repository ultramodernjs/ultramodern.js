import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { Project } from './projects.mts';

export type Finding = {
  file: string;
  line: number;
  column: number;
  code: number;
  severity: string;
  message: string;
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
    if (match) {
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
      if (previous) previous.message += `\n${line}`;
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
    (!files.size && !diagnostics.length)
  ) {
    throw new Error(
      `${name}: unexpected compiler exit ${status}: ${text.slice(0, 1000)}`,
    );
  }
  return { diagnostics, files };
}

// Keep the command identical across the two revisions. Never point several
// parallel projects at the tsbuildinfo used by the package build.
export async function compile(
  project: Project,
  executable: string,
  cache: string,
  index: number,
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
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const errors = Buffer.concat(stderr).toString().trim();
    if (errors) throw new Error(`${name}: ${errors.slice(0, 1500)}`);
    const result = parseOutput(
      Buffer.concat(stdout).toString(),
      status,
      overlay,
      name,
    );
    const skipped = project.roots?.filter(file => !result.files.has(file));
    if (skipped?.length)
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

// Separate copies preserve source-level directives. Never inject test errors
// into developers' files or a build that might subsequently be published.
export async function proveSources(
  sources: string[],
  project: Project,
  executable: string,
  cache: string,
) {
  const dir = mkdtempSync(resolve('packages/server/bff-effect/.coverage-'));
  const helper = join(dir, 'helper.ts');
  const proofs = [];
  try {
    writeFileSync(helper, 'export { log as auditLog } from "effect/Effect";\n');
    for (let start = 0; start < sources.length; start += 200) {
      const batch = sources.slice(start, start + 200).map((source, index) => {
        const id = start + index;
        const file = local(join(dir, `${id}-${basename(source)}`));
        const proof = probe(
          source,
          readFileSync(source, 'utf8'),
          id,
          './helper.ts',
        );
        writeFileSync(file, proof.contents);
        return { source, file, proof };
      });
      const roots = batch.map(item => item.file);
      const config = { ...project.config, files: roots };
      const { diagnostics } = await compile(
        { name: `proof/${start}`, directory: '.', config, roots },
        executable,
        cache,
        -start - 1,
      );
      const byFile = Map.groupBy(diagnostics, d => d.file);
      for (const { source, file, proof } of batch) {
        const result = verifyProbe(proof, byFile.get(file) ?? []);
        proofs.push({
          source,
          type: result.type,
          effect: proof.effectLine === null ? null : result.effect,
        });
      }
    }
    return proofs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
