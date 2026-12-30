import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  auditDependencyClosure,
  verifyStrictInstallInputs,
} from '../published-create-proof/dependency-closure-audit.mjs';

const integrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
const release = {
  packages: [],
  targetScope: 'bleedingdev',
  manifestSha256: 'a'.repeat(64),
};

/** @param {string} projectDir @param {string} file @param {object} value */
const writeInput = (projectDir, file, value) =>
  fs.writeFileSync(path.join(projectDir, file), JSON.stringify(value));

test('frozen install accepts a fresh release only with audited integrity and policy', async t => {
  const projectDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'immediate-release-'),
  );
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const lock = {
    lockfileVersion: '9.0',
    importers: {
      '.': {
        dependencies: {
          'arbitrary-third-party': { specifier: '42.7.9', version: '42.7.9' },
        },
      },
    },
    packages: { 'arbitrary-third-party@42.7.9': { resolution: { integrity } } },
    snapshots: { 'arbitrary-third-party@42.7.9': {} },
  };
  const policy = {
    minimumReleaseAge: 0,
    trustPolicy: 'no-downgrade',
    trustPolicyIgnoreAfter: 1440,
  };
  writeInput(projectDir, 'pnpm-lock.yaml', lock);
  writeInput(projectDir, 'pnpm-workspace.yaml', policy);
  let registryIntegrity = integrity;
  const options = {
    projectDir,
    release,
    registryUrl: 'https://registry.npmjs.org/',
    parseYamlImpl: JSON.parse,
    verifyYamlTool: false,
    fetchImpl: async () =>
      Response.json({
        versions: { '42.7.9': { dist: { integrity: registryIntegrity } } },
        time: { '42.7.9': new Date().toISOString() },
      }),
  };
  const audit = await auditDependencyClosure(options);
  assert.deepEqual(audit.closureIdentities, [
    { name: 'arbitrary-third-party', version: '42.7.9', integrity },
  ]);
  assert.doesNotThrow(() =>
    verifyStrictInstallInputs(projectDir, audit, { parseYamlImpl: JSON.parse }),
  );
  registryIntegrity = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;
  await assert.rejects(auditDependencyClosure(options), /integrity mismatch/);
  writeInput(projectDir, 'pnpm-workspace.yaml', {
    ...policy,
    trustPolicy: 'off',
  });
  registryIntegrity = integrity;
  await assert.rejects(auditDependencyClosure(options), /no-downgrade/);
  writeInput(projectDir, 'pnpm-workspace.yaml', policy);
  fs.appendFileSync(path.join(projectDir, 'pnpm-lock.yaml'), ' ');
  assert.throws(
    () =>
      verifyStrictInstallInputs(projectDir, audit, {
        parseYamlImpl: JSON.parse,
      }),
    /differs from the audited/,
  );
});

test('the pinned Node.js runtime must match the checksums Node.js publishes', t => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-release-'));
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const directory = 'https://nodejs.org/download/release/v26.15.1/';
  const digest = Buffer.alloc(32, 3);
  const file = 'node-v26.15.1-linux-x64.tar.gz';
  const lock = {
    lockfileVersion: '9.0',
    importers: {
      '.': {
        devDependencies: {
          node: { specifier: 'runtime:26.15.1', version: 'runtime:26.15.1' },
        },
      },
    },
    packages: {
      'node@runtime:26.15.1': {
        version: '26.15.1',
        resolution: {
          type: 'variations',
          variants: [
            {
              resolution: {
                url: `${directory}${file}`,
                integrity: `sha256-${digest.toString('base64')}`,
              },
            },
          ],
        },
      },
    },
    snapshots: { 'node@runtime:26.15.1': {} },
  };
  writeInput(projectDir, 'pnpm-lock.yaml', lock);
  writeInput(projectDir, 'pnpm-workspace.yaml', {
    trustPolicy: 'no-downgrade',
    trustPolicyIgnoreAfter: 1440,
  });
  let published = digest.toString('hex');
  /** @type {string[]} */
  const requests = [];
  const options = {
    projectDir,
    release,
    registryUrl: 'https://registry.npmjs.org/',
    parseYamlImpl: JSON.parse,
    verifyYamlTool: false,
    /** @param {string|URL|Request} url */
    fetchImpl: url => {
      requests.push(String(url));
      return Promise.resolve(new Response(`${published}  ${file}\n`));
    },
  };
  return auditDependencyClosure(options).then(({ closureIdentities }) => {
    assert.deepEqual(requests, [`${directory}SHASUMS256.txt`]);
    assert.deepEqual(closureIdentities, [
      {
        name: 'node',
        version: '26.15.1',
        integrity: `sha256-${digest.toString('base64')}`,
      },
    ]);
    published = Buffer.alloc(32).toString('hex');
    return assert.rejects(
      auditDependencyClosure(options),
      /checksum mismatch/u,
    );
  });
});
