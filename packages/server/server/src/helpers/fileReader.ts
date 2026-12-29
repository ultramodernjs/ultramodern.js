import type { Rspack } from '@modern-js/builder';
import type { FileReader } from '@modern-js/runtime-utils/fileReader';
import type { Middleware } from '@modern-js/server-core';

export const initFileReader = (
  compiler: Rspack.Compiler | Rspack.MultiCompiler | null,
  reader: FileReader,
): Middleware => {
  let isInit = false;

  return (_ctx, next) => {
    try {
      if (!isInit) {
        isInit = true;
        // With writeToDisk disabled the HTML lives in the compiler's filesystem.
        const resolvedCompiler =
          compiler != null && 'compilers' in compiler
            ? compiler.compilers[0]
            : compiler;
        const outputFileSystem = resolvedCompiler?.outputFileSystem;
        if (outputFileSystem == null) {
          reader.reset();
        } else {
          reader.reset(outputFileSystem);
        }
      }
      return next();
    } catch (error) {
      return Promise.reject(error);
    }
  };
};
