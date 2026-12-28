#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isNativeRegistryRequest,
  supportProtocol as protocol,
} from '../ultramodern-support-artifacts/admitted-cohort.mjs';
import { isDirectRun } from './lib/direct-run.mjs';
import {
  supportWorkspaceImporters,
  verifySupportConsumer,
} from './verify-support-consumer.mjs';

export { supportWorkspaceImporters } from './verify-support-consumer.mjs';

/** @param {Pick<Parameters<typeof verifySupportConsumer>[0], 'root'|'fetchArtifact'|'readGithub'|'signal'>} options */
export async function verifySupportWorkspace({
  root,
  fetchArtifact,
  readGithub,
  signal,
}) {
  const selectedImporters = [];
  let descriptor;
  for (const importer of supportWorkspaceImporters(root)) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(importer, 'package.json'), 'utf8'),
    );
    const selected = Object.keys(protocol.cohort).filter(
      name =>
        !isNativeRegistryRequest(manifest, name) &&
        ['dependencies', 'devDependencies', 'optionalDependencies'].some(
          block => Object.hasOwn(manifest[block] ?? {}, name),
        ),
    );
    const commits = Object.hasOwn(
      manifest.ultramodern ?? {},
      'supportArtifacts',
    );
    if (commits) {
      protocol.validateDescriptor(manifest.ultramodern.supportArtifacts);
      if (descriptor !== undefined)
        assert.deepEqual(
          manifest.ultramodern.supportArtifacts,
          descriptor,
          'Workspace importers disagree on support authority',
        );
      descriptor = manifest.ultramodern.supportArtifacts;
    }
    if (selected.length > 0) {
      selectedImporters.push({
        importer,
        descriptor: manifest.ultramodern?.supportArtifacts,
      });
    }
  }
  // Each importer is verified on its own installed graph and scratch
  // directory and only reads the workspace, so all of them run at once: the
  // wait is the artifact and GitHub reads, not the checks. The receipts keep
  // the importers' order.
  const receipts = await Promise.all(
    selectedImporters.map(({ importer, descriptor: importerDescriptor }) =>
      verifySupportConsumer({
        root: importer,
        workspaceRoot: root,
        descriptor: importerDescriptor,
        ...(fetchArtifact === undefined ? {} : { fetchArtifact }),
        ...(readGithub === undefined ? {} : { readGithub }),
        ...(signal === undefined ? {} : { signal }),
      }),
    ),
  );
  assert(
    receipts.length,
    'Release acceptance requires actual selected support importers; registry fallback is not accepted',
  );
  return {
    schema: 'ultramodern.support-workspace.v1',
    root: fs.realpathSync(root),
    importers: receipts,
  };
}

if (isDirectRun(import.meta.url)) {
  try {
    assert(
      process.argv.length === 4 &&
        process.argv[2] === '--root' &&
        process.argv[3] !== undefined,
      'Usage: --root <installed workspace>',
    );
    console.log(
      JSON.stringify(
        await verifySupportWorkspace({ root: process.argv[3] }),
        null,
        2,
      ),
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
