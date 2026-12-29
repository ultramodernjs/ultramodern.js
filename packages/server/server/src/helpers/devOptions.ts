import type { BuilderInstance } from '@modern-js/builder';
import type { DevServerOptions } from '../types';

export const getDevOptions = (devOptions: DevServerOptions) => {
  const defaultOptions: DevServerOptions = {
    https: false,
    server: {},
  };
  return {
    ...defaultOptions,
    ...devOptions,
  };
};

export function getDevAssetPrefix(builder?: BuilderInstance) {
  return new Promise<string>(resolve => {
    if (builder === undefined) {
      return resolve('');
    }

    builder.onAfterCreateCompiler(params => {
      const webCompiler =
        'compilers' in params.compiler
          ? params.compiler.compilers.find(
              c => c.name === 'web' || c.name === 'client',
            )
          : params.compiler;

      const publicPath = webCompiler?.options?.output?.publicPath;
      if (typeof publicPath === 'string' && publicPath.length > 0) {
        // remove host and port
        const formatPublicPath = publicPath.replace(/^https?:\/\/[^/]+/, '');
        return resolve(formatPublicPath);
      }

      return resolve('');
    });
  });
}
