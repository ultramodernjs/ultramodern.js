import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createWorkerRuntimeContextResolver } from '../src/cloudflare-runtime-context';

const request = '@modern-js/runtime/context';

it('unifies the Worker provider and consumer across physical peer variants without accepting foreign runtimes', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'worker-runtime-context-'));
  const install = (
    issuer: string,
    version: string,
    name = '@bleedingdev/modern-js-runtime',
  ) => {
    const directory = path.join(root, issuer);
    const publication = path.join(root, `peer-${issuer}`);
    mkdirSync(path.join(directory, 'node_modules/@modern-js'), {
      recursive: true,
    });
    mkdirSync(publication);
    writeFileSync(
      path.join(publication, 'package.json'),
      JSON.stringify({
        name,
        version,
        ultramodern: { sourceName: '@modern-js/runtime' },
        exports: {
          './package.json': './package.json',
          './context': './context.cjs',
        },
      }),
    );
    writeFileSync(
      path.join(publication, 'context.cjs'),
      'module.exports = { InternalRuntimeContext: {} };',
    );
    symlinkSync(
      publication,
      path.join(directory, 'node_modules/@modern-js/runtime'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const require = createRequire(path.join(directory, 'package.json'));
    return { require, data: { request, context: directory } };
  };
  try {
    const provider = install('application', '3.11.3');
    const consumer = install('router', '3.11.3');
    const read = ({ require, data }: typeof provider) =>
      require(data.request).InternalRuntimeContext;
    expect(read(provider)).not.toBe(read(consumer));
    const resolve = createWorkerRuntimeContextResolver(provider.data.context);
    resolve(provider.data);
    resolve(consumer.data);
    expect(read(provider)).toBe(read(consumer));

    const foreignVersion = install('foreign-version', '3.11.4');
    const foreignProvider = install(
      'foreign-provider',
      '3.11.3',
      'foreign-runtime',
    );
    expect(() => resolve(foreignVersion.data)).toThrow(
      'expected @bleedingdev/modern-js-runtime@3.11.3',
    );
    expect(() => resolve(foreignProvider.data)).toThrow(
      'expected @bleedingdev/modern-js-runtime@3.11.3',
    );
    const unrelated = {
      context: consumer.data.context,
      request: '@modern-js/runtime/router',
    };
    resolve(unrelated);
    expect(unrelated.request).toBe('@modern-js/runtime/router');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
