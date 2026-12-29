#!/usr/bin/env node

const path = require('path');
const { parseCliArgs } = require('../lib/cli-kit');
const { runBoundaryGuardChecks } = require('./validator');

/** @param {string[]} argv */
const parseArgs = argv =>
  parseCliArgs(argv, {
    defaults: {
      profilePath: 'scripts/boundary-guards/profile.json',
      allowEmptyManifests: false,
    },
    options: {
      profile: {
        key: 'profilePath',
        requiredValue: false,
      },
      'allow-empty-manifests': {
        key: 'allowEmptyManifests',
        type: 'boolean',
      },
    },
  });

const main = () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.profilePath === undefined || args.profilePath === '') {
    throw new Error('--profile requires a value');
  }
  const report = runBoundaryGuardChecks({
    profilePath: path.resolve(args['profilePath']),
    rootDir: process.cwd(),
  });

  process.stdout.write(
    `[boundary-guards] anti-pattern checks passed:\n${JSON.stringify(
      report,
      null,
      2,
    )}\n`,
  );
};

try {
  main();
} catch (error) {
  process.stderr.write(
    `[boundary-guards] anti-pattern checks failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
