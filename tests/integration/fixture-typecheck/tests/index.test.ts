import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setSuiteTimeout } from '../../../utils/setSuiteTimeout';

setSuiteTimeout(1000 * 60 * 4);

const testsRoot = path.resolve(__dirname, '../../..');

const {
  resolveTsgoBin,
} = require('../../../../scripts/lib/tsgo-invocation.js');
const tscBin = resolveTsgoBin({ requireFrom: require });

const fixtureTypechecks = [
  {
    name: 'routes-tanstack-mf remote',
    cwd: 'integration/routes-tanstack-mf/mf-remote',
    tsconfig: 'tsconfig.typecheck.json',
  },
  {
    name: 'routes-tanstack-mf remote 2',
    cwd: 'integration/routes-tanstack-mf/mf-remote-2',
    tsconfig: 'tsconfig.typecheck.json',
  },
  {
    name: 'bff-effect',
    cwd: 'integration/bff-effect',
    tsconfig: 'tsconfig.json',
  },
  {
    name: 'superapp-portfolio',
    cwd: 'integration/superapp-portfolio',
    tsconfig: 'tsconfig.json',
  },
  {
    name: 'deploy',
    cwd: 'integration/deploy',
    tsconfig: 'tsconfig.typecheck.json',
  },
  {
    name: 'backend context type contract',
    cwd: 'integration/bff-effect',
    tsconfig: 'tsconfig.backend-context.json',
  },
] as const;

function runFixtureTypecheck(fixture: (typeof fixtureTypechecks)[number]) {
  try {
    execFileSync(
      process.execPath,
      [tscBin, '--noEmit', '-p', fixture.tsconfig],
      {
        cwd: path.join(testsRoot, fixture.cwd),
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
  } catch (error: unknown) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    const diagnostics = [stdout, stderr].filter(Boolean).join('\n');
    throw new Error(
      `${fixture.name} typecheck failed in ${fixture.cwd}:\n${diagnostics || String(error)}`,
      { cause: error },
    );
  }
}

describe('fork fixture typechecks', () => {
  for (const fixture of fixtureTypechecks) {
    test(`${fixture.name} passes TypeScript 7`, () => {
      runFixtureTypecheck(fixture);
    });
  }
});
