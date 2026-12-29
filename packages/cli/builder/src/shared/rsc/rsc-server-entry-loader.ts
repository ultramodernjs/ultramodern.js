import type { Rspack } from '@rsbuild/core';

const directive = 'use server-entry';

export default async function rscServerEntryLoader(
  this: Pick<Rspack.LoaderContext, 'cacheable' | 'resourcePath'>,
  source: string,
) {
  this.cacheable(true);

  // Rspack still owns TS/JSX emission, React Compiler and SWC WASM plugins.
  // Read only the prologue here so those transforms receive the original syntax.
  const { langFromPath, parseSync } = await import('@swc-next/parser');
  const lang = langFromPath(this.resourcePath);
  const { program } = parseSync(source, {
    lang: lang === 'js' ? 'jsx' : lang,
    sourceType: 'unambiguous',
    comments: 'none',
    errorRecovery: true,
  });

  if (
    program.body.some(
      statement =>
        statement.type === 'ExpressionStatement' &&
        statement.directive === directive,
    )
  ) {
    return source;
  }

  const declaration = `'${directive}';\n`;
  if (program.hashbang == null) {
    return declaration + source;
  }

  const end = program.hashbang.end;
  const lineEnding = /^(?:\r\n|[\r\n\u2028\u2029])/.exec(source.slice(end));
  if (lineEnding === null) {
    return `${source}\n${declaration}`;
  }
  const insertion = end + lineEnding[0].length;
  return source.slice(0, insertion) + declaration + source.slice(insertion);
}
