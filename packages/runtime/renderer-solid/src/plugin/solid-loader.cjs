const babel = require('@babel/core');
const compiler = require('@solidjs/compiler');
const { markerVisitor, resolveLazyModule } = require('./lazy-modules.cjs');

/** @import { SourceMapInput } from '@jridgewell/remapping' with { 'resolution-mode': 'import' } */

/**
 * @this {{ addDependency(file: string): void, getOptions(): { projectRoot: string, server: boolean, isProd: boolean, sourceExtensions?: string[] }, resourcePath: string, async(): (error: unknown, code?: string | null, map?: unknown) => void }}
 * @param {string} source
 * @param {SourceMapInput} [inputMap]
 */
module.exports = async function solidLoader(source, inputMap) {
  const callback = this.async();
  const { projectRoot, server, isProd, sourceExtensions } = this.getOptions();
  const filename = this.resourcePath;
  /** @type {SourceMapInput[]} */
  const maps = [];
  /** @param {import('@solidjs/compiler').TransformResult | import('@babel/core').FileResult | null} result */
  const step = result => {
    if (result == null || typeof result.code !== 'string') {
      throw new Error(
        `The native Solid compiler produced no code for ${filename}`,
      );
    }
    if (typeof result.map === 'string') {
      if (result.map !== '') maps.unshift(result.map);
    } else if (result.map != null) {
      // Babel 8 provides readonly arrays; remapping takes mutable map inputs.
      const { names, sources, sourcesContent, ignoreList, ...map } = result.map;
      maps.unshift({
        ...map,
        names: [...names],
        sources: [...sources],
        ...(sourcesContent === undefined
          ? {}
          : { sourcesContent: [...sourcesContent] }),
        ...(ignoreList === undefined ? {} : { ignoreList: [...ignoreList] }),
      });
    }
    return result.code;
  };
  try {
    const { default: remapping } = await import('@jridgewell/remapping');
    if (inputMap != null && inputMap !== '') maps.push(inputMap);
    let code = step(
      compiler.transformLazy(source, { filename, sourceMap: true }),
    );
    code = step(
      babel.transformSync(code, {
        filename,
        babelrc: false,
        configFile: false,
        sourceMaps: true,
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
      }),
    );
    const applicationSource =
      !filename.includes('/node_modules/') ||
      filename.includes('/node_modules/.modern-js/solid/');
    if (!server && !isProd && applicationSource) {
      code = step(
        compiler.transformRefresh(code, {
          filename,
          bundler: 'standard',
          importSource: 'solid-js/refresh',
          jsx: false,
          fixRender: true,
          granular: true,
          sourceMap: true,
        }),
      );
    }
    code = step(
      compiler.transform(code, {
        filename,
        moduleName: '@solidjs/web',
        generate: server ? 'ssr' : 'dom',
        hydratable: true,
        dev: !isProd,
        sourceMap: true,
      }),
    );
    const map = maps.length > 0 ? remapping(maps, () => null) : undefined;
    callback(null, code, map);
  } catch (error) {
    callback(error);
  }
};
