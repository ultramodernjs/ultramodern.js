import { expect, test } from '@playwright/test';
import { join } from 'path';
import sourceMap from 'source-map';
import { build } from '../../scripts/shared';

const fixtures = __dirname;

async function validateSourceMap(
  rawSourceMap: string,
  generatedPositions: {
    line: number;
    column: number;
  }[],
) {
  const consumer = await new sourceMap.SourceMapConsumer(rawSourceMap);

  const originalPositions = generatedPositions.map(generatedPosition =>
    consumer.originalPositionFor({
      line: generatedPosition.line,
      column: generatedPosition.column,
    }),
  );

  consumer.destroy();
  return originalPositions;
}

test('source-map', async () => {
  const builder = await build({
    cwd: fixtures,
    entry: {
      main: join(fixtures, 'src/index.js'),
    },
    builderConfig: {
      output: {
        legalComments: 'none',
      },
      splitChunks: false,
    },
  });

  const files = await builder.unwrapOutputJSON(false);
  const [, jsMapContent] = Object.entries(files).find(
    ([name]) => name.includes('static/js/') && name.endsWith('.js.map'),
  )!;

  const [, jsContent] = Object.entries(files).find(
    ([name]) => name.includes('static/js/') && name.endsWith('.js'),
  )!;

  const appContentIndex = jsContent.indexOf('Hello Builder!');
  const indexContentIndex = jsContent.indexOf('window.document.title');
  expect(appContentIndex).toBeGreaterThanOrEqual(0);
  expect(indexContentIndex).toBeGreaterThanOrEqual(0);

  // Source maps use one-based lines and zero-based UTF-16 columns.
  const generatedPosition = (offset: number) => {
    const lines = jsContent.slice(0, offset).split('\n');
    return { line: lines.length, column: lines.at(-1)!.length };
  };
  const originalPositions = (
    await validateSourceMap(jsMapContent, [
      generatedPosition(appContentIndex),
      generatedPosition(indexContentIndex),
    ])
  ).map(o => ({
    ...o,
    source: o.source!.split('webpack-builder-source-map/')[1] || o.source,
  }));

  expect(originalPositions[0]).toEqual({
    source: '../../../src/App.jsx',
    line: 2,
    column: 24,
    name: null,
  });
  expect(originalPositions[1]).toEqual({
    source: '../../../src/index.js',
    line: 5,
    column: 0,
    name: 'window',
  });
});
