#!/usr/bin/env node
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import * as core from '../../ultramodern-artifacts/main.mjs';
import * as installedProtocol from './protocol.mjs';
import { releaseRecipe } from './recipes.mjs';
export const currentProducer = (env = process.env) =>
  core.currentProducer({ protocol: installedProtocol, env });
/** @param {string|undefined} token */
export const writerApi = token =>
  core.writerApi({ protocol: installedProtocol, token });
/**
 * @param {string[]} argv
 * @param {Partial<Omit<Parameters<typeof core.runArtifactCommand>[0], 'protocol'|'argv'>>} options
 */
export async function main(
  argv = process.argv.slice(2),
  {
    env = process.env,
    recipeFactory = releaseRecipe,
    reconstructArtifacts,
  } = {},
) {
  const { NATIVE_OCTANE_CANDIDATE: octaneCandidate = 'octane-0.20.0' } = env;
  assert.equal(octaneCandidate, 'octane-0.20.0', 'unknown Octane candidate');
  return core.runArtifactCommand({
    protocol: installedProtocol,
    recipeFactory,
    argv,
    env,
    ...(reconstructArtifacts === undefined ? {} : { reconstructArtifacts }),
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
