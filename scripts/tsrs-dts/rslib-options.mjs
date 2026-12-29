import { fileURLToPath } from 'node:url';

export function getDtsCompilerOptions(env = process.env) {
  const compilerModule = env['ULTRAMODERN_DTS_COMPILER_MODULE'];
  return {
    tsgo: true,
    typescriptPath:
      compilerModule !== undefined && compilerModule !== ''
        ? compilerModule
        : fileURLToPath(new URL('./version.cjs', import.meta.url)),
  };
}
