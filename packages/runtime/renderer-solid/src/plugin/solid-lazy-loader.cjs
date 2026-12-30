const babel = require('@babel/core');
const compiler = require('@solidjs/compiler');
const {
  hasLazyMarker,
  markerVisitor,
  resolveLazyModule,
} = require('./lazy-modules.cjs');

/** @import { SourceMapInput } from '@jridgewell/remapping' with { 'resolution-mode': 'import' } */

/**
 * Name each static `lazy()` import by its module manifest key, before the
 * official Solid loaders refresh and compile the module.
 * @this {{ addDependency(file: string): void, getOptions(): { projectRoot: string, sourceExtensions?: string[] }, resourcePath: string, async(): (error: unknown, code?: string | null, map?: unknown) => void }}
 * @param {string} source
 * @param {SourceMapInput} [inputMap]
 */
module.exports = async function solidLazyLoader(source, inputMap) {
  const callback = this.async();
  const { projectRoot, sourceExtensions } = this.getOptions();
  const filename = this.resourcePath;
  try {
    const lazy = compiler.transformLazy(source, { filename, sourceMap: true });
    if (!hasLazyMarker(lazy.code)) {
      callback(null, source, inputMap);
      return;
    }
    const result = babel.transformSync(lazy.code, {
      filename,
      babelrc: false,
      configFile: false,
      sourceMaps: true,
      ...(lazy.map == null ? {} : { inputSourceMap: JSON.parse(lazy.map) }),
      parserOpts: { plugins: ['typescript', 'jsx'] },
      plugins: [
        () => ({
          visitor: markerVisitor((marker, specifier) => {
            const module = resolveLazyModule(
              filename,
              specifier,
              projectRoot,
              sourceExtensions,
            );
            this.addDependency(module.filename);
            marker.node.value = module.key;
          }),
        }),
      ],
    });
    if (typeof result?.code !== 'string' || result.map == null) {
      throw new Error(`Solid lazy transform produced no code for ${filename}`);
    }
    if (inputMap == null || inputMap === '') {
      callback(null, result.code, result.map);
      return;
    }
    const { default: remapping } = await import('@jridgewell/remapping');
    callback(
      null,
      result.code,
      remapping([JSON.stringify(result.map), inputMap], () => null),
    );
  } catch (error) {
    callback(error);
  }
};
