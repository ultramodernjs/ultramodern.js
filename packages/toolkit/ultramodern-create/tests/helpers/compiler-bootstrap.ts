import fs from 'node:fs';
import path from 'node:path';

export function compilerBootstrapFixture(
  root: string,
  options: {
    compilerLog?: string;
    unavailable?: boolean;
    executable?: string;
  } = {},
) {
  const carrier = path.join(
    root,
    'node_modules/@modern-js/app-tools-extensions',
  );
  const compilerLog = options.compilerLog ?? path.join(root, 'compiler.json');
  fs.mkdirSync(path.join(carrier, 'compiler'), { recursive: true });
  fs.writeFileSync(
    path.join(carrier, 'package.json'),
    JSON.stringify({
      name: '@modern-js/app-tools-extensions',
      exports: { './internal-effect-payload': './compiler/resolve.cjs' },
    }),
  );
  fs.writeFileSync(
    path.join(carrier, 'compiler/resolve.cjs'),
    `exports.resolveOwnedEffectCompiler = ({ from }) => {
  require('node:fs').writeFileSync(${JSON.stringify(compilerLog)}, JSON.stringify({ from }));
  return ${JSON.stringify(
    options.unavailable
      ? { kind: 'absent' }
      : { kind: 'owned', executable: options.executable ?? process.execPath },
  )};
};
`,
  );
  return { compilerLog };
}
