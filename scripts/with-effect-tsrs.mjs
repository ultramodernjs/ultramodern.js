#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import compilerProvider from './tsrs-dts/compiler.cjs';

const compiler = compilerProvider.getExePath();
function main() {
  const args = process.argv.slice(2);
  let command = args[0]?.startsWith('--') === true ? compiler : args.shift();
  if (command === undefined || command === '') {
    process.stderr.write(
      'Usage: node scripts/with-effect-tsrs.mjs <command> [args...]\n',
    );
    return 1;
  }
  // Reuse the calling pnpm and Node instead of resolving a different proto shim.
  const packageManager =
    command === 'pnpm' ? process.env['npm_execpath'] : undefined;
  if (packageManager !== undefined && packageManager !== '') {
    if (/\.[cm]?js$/.test(packageManager)) {
      command = process.execPath;
      args.unshift(packageManager);
    } else {
      command = packageManager;
    }
  }
  const result = spawnSync(command, args, {
    env: {
      ...process.env,
      EFFECT_TSGO_BIN: compiler,
      TSRS_FAST: process.env['TSRS_FAST'] || '1',
      ULTRAMODERN_DTS_COMPILER_MODULE: join(
        dirname(fileURLToPath(import.meta.url)),
        'tsrs-dts/version.cjs',
      ),
    },
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error !== undefined) {
    process.stderr.write(`${result.error.message}\n`);
  }
  if (result.signal !== null) process.kill(process.pid, result.signal);
  return result.status ?? 1;
}

process.exitCode = main();
