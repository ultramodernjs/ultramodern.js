import { describe, expect, it } from '@rstest/core';
import rscServerEntryLoader from '../src/shared/rsc/rsc-server-entry-loader';

const run = (source: string) =>
  rscServerEntryLoader.call(
    { resourcePath: '/src/routes/page.tsx', cacheable() {} },
    source,
  );

describe('RSC server-entry loader', () => {
  it.each([
    '// "use server-entry"\nexport default () => <main />;',
    'const label = "use server-entry";',
    'const label = `use server-entry`;',
    'export {};\n"use server-entry";',
  ])('adds the directive when not in the prologue: %s', async source => {
    expect(await run(source)).toBe(`'use server-entry';\n${source}`);
  });

  it('preserves an existing directive and untouched TSX', async () => {
    const source = `/* heading */\n"";\n"use strict";\n"use server-entry";\nexport default (x: number) => <main>{x}</main>;`;
    expect(await run(source)).toBe(source);
  });

  it('keeps the shebang first', async () => {
    expect(await run('#!/usr/bin/env node\nexport {};')).toBe(
      "#!/usr/bin/env node\n'use server-entry';\nexport {};",
    );
  });
});
