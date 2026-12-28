import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OctaneTypecheckResult } from '../../packages/runtime/renderer-octane/dist/types/typecheck.js';
import base from '../../packages/toolkit/ultramodern-create/templates/tsconfig.base.json' with {
  type: 'json',
};

const renderer = 'packages/runtime/renderer-octane';
const admission = 'tests/ultramodern-renderers/octane-admission';

export function assertProjection(
  result: Pick<OctaneTypecheckResult, 'files' | 'diagnostics'>,
  probes: Map<string, number>,
) {
  for (const [file, line] of probes) {
    if (
      !result.files.includes(file) ||
      !result.diagnostics.some(
        d =>
          d.fileName === file &&
          d.line === line &&
          d.code === 2322 &&
          d.category === 'error' &&
          d.origin === 'typescript',
      )
    )
      throw new Error(`Missing Octane typecheck proof: ${file}:${line}`);
  }
}

export async function checkOctane(files: string[]) {
  if (
    !files.length ||
    files.some(
      file =>
        !file.endsWith('.tsrx') ||
        file.startsWith('/') ||
        file.split('/').includes('..'),
    )
  ) {
    throw new Error('Expected project-relative Octane files');
  }
  const {
    checkOctaneProject,
  }: typeof import('../../packages/runtime/renderer-octane/dist/types/typecheck.js') =
    await import(
      pathToFileURL(resolve(renderer, 'dist/esm-node/typecheck.mjs')).href
    );
  const temp = await mkdtemp(resolve(renderer, '.coverage-'));
  try {
    for (const file of [...files, `${admission}/src/plain.ts`]) {
      const target = resolve(temp, file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(file, target);
    }
    const project = resolve(temp, 'tsconfig.json');
    const config = JSON.parse(
      await readFile(resolve(admission, 'tsconfig.json'), 'utf8'),
    );
    await writeFile(
      project,
      JSON.stringify({
        ...config,
        compilerOptions: {
          ...config.compilerOptions,
          plugins: base.compilerOptions.plugins,
        },
        files: [
          // Resolve the pnpm link so Node declarations find their own undici-types.
          await realpath(
            resolve(renderer, 'node_modules/@types/node/index.d.ts'),
          ),
          ...files,
        ],
        include: [],
      }),
    );
    const original = checkOctaneProject({ project });
    const probes = new Map<string, number>();
    for (const file of files) {
      const target = resolve(temp, file);
      if (!original.files.includes(target))
        throw new Error(`Octane skipped ${file}`);
      const source = await readFile(target, 'utf8');
      probes.set(target, source.split(/\r\n?|\n/u).length + 1);
      await appendFile(target, '\nexport const __auditProof: never = 1;\n');
    }
    assertProjection(checkOctaneProject({ project }), probes);
    const stable = (text: string) =>
      text
        .replaceAll(`${temp}/`, '')
        .replaceAll(`${process.cwd()}/`, '')
        .replaceAll(`${relative('.', temp)}/`, '')
        .replace(/\.octane-typecheck-[\da-f-]+\.json/gu, 'tsconfig.json');
    return original.diagnostics.map(d => ({
      file: d.fileName ? stable(relative('.', d.fileName)) : '<octane>',
      line: d.line ?? 1,
      column: d.column ?? 1,
      code: typeof d.code === 'number' ? d.code : 0,
      severity: d.category,
      message: stable(
        typeof d.code === 'string' ? `${d.code}: ${d.text}` : d.text,
      ),
    }));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
