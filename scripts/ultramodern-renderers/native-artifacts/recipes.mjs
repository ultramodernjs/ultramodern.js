import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateRecipe,
  verifySourceQualification,
} from '../../ultramodern-artifacts/reconstruct.mjs';
import * as nativeProtocol from './protocol.mjs';
import { exactKeys, sha256 } from './protocol.mjs';
import {
  assertOwningLicense,
  owningLicenses,
  qualifyAdapterSource,
  qualifyRouterSource,
  qualifyRuntimePairSource,
  runtimePairNames,
} from './source-qualification.mjs';

const repo = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const routerProvenancePath = path.join(
  repo,
  'scripts/ultramodern-renderers/router-corrections/provenance.json',
);
const routerPatch =
  '6a2ebee5cc73df367ba768b9a950dee2a57ec0c93122ded77e5342ca8640df24';
const adapterName = '@octanejs/tanstack-router';
const corrections = 'scripts/ultramodern-renderers/octane-corrections';
const candidateDirectory = `${corrections}/octane-0.20.0`;

/**
 * @typedef {import('./source-qualification.mjs').RuntimeName} RuntimeName
 * @typedef {import('./source-qualification.mjs').Recipe} PackageRecipe
 * @typedef {import('../../ultramodern-artifacts/reconstruct.mjs').Work} Work
 * @typedef {{workDirectory:string,directory?:string|undefined}} Qualification
 * @typedef {{path:string,bytes:number,sha256:string}} Entry
 * @typedef {{version:string,url:string,integrity:string,licenseSha256:string}} UpstreamPackage
 * @param {string} root
 */
function octaneRecipeInputs(root) {
  /** @type {{upstream:{packages:Record<string,UpstreamPackage>,tags:Record<string,string>,commit:string,sourceArchive:{integrity:string}},candidates:Record<string,{sha256:string}>}} */
  const { upstream, candidates } = JSON.parse(
    fs.readFileSync(
      path.join(root, candidateDirectory, 'provenance.json'),
      'utf8',
    ),
  );
  const protocol = nativeProtocol;
  /** @param {typeof adapterName | RuntimeName} name */
  const input = name => {
    const pkg = upstream.packages[name];
    assert(pkg);
    assert.equal(pkg.version, protocol.cohort[name]);
    assert.equal(upstream.tags[`${name}@${pkg.version}`], upstream.commit);
    assertOwningLicense(name, pkg.licenseSha256);
    return { ...pkg, name };
  };
  const adapter = input(adapterName);
  const runtime = runtimePairNames.map(input);
  /** @param {{name:string,version:string}} input */
  const patchName = ({ name, version }) =>
    `${name.replace('/', '__')}@${version}`;
  const adapterFilename = `${patchName(adapter)}.shared-core-peer.patch`;
  const candidate = candidates[adapterFilename];
  assert(candidate);
  return {
    adapter,
    runtime,
    commit: upstream.commit,
    archiveIntegrity: upstream.sourceArchive.integrity,
    adapterPath: `${candidateDirectory}/${adapterFilename}`,
    adapterPatch: candidate.sha256,
    runtimePaths: runtime.map(input =>
      input.name === 'octane'
        ? 'patches/octane@0.20.0.css-properties.patch'
        : `patches/${patchName(input)}.parallel-loader.patch`,
    ),
  };
}

/** @param {string} root @param {string[]} runtimePaths */
function verifyCandidateHandoff(root, runtimePaths) {
  const receiptPath = path.join(
    root,
    candidateDirectory,
    'parallel-loader-runtime-handoff.json',
  );
  assert(
    fs.existsSync(receiptPath),
    'Octane 0.20.0 awaits the authenticated native compatibility handoff',
  );
  /** @type {{schema:string,candidate:string,sourceSha:string,run:{id:string,attempt:string},toolchain:object,inputs:Entry[],patches:Entry[]}} */
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.schema, 'runtime-patch-handoff/v1');
  assert.equal(receipt.candidate, 'octane-0.20.0');
  assert.match(receipt.sourceSha, /^[a-f0-9]{40}$/u);
  assert.match(receipt.run?.id, /^[1-9][0-9]*$/u);
  assert.match(receipt.run?.attempt, /^[1-9][0-9]*$/u);
  assert.deepEqual(receipt.toolchain, {
    node: '26.15.1',
    pnpm: '12.31.0',
    mise: '2026.11.8',
  });
  const expectedInputs = [
    `${candidateDirectory}/runtime-source.patch`,
    `${candidateDirectory}/rspack-source.patch`,
    `${candidateDirectory}/rspack-tests.patch`,
    `${corrections}/runtime-tests.patch`,
    `${corrections}/typescript-compat/typescript-source.patch`,
    `${corrections}/typescript-compat/native-signals-source.patch`,
    `${corrections}/typescript-compat/volar-core-source.patch`,
    `${candidateDirectory}/provenance.json`,
    `${candidateDirectory}/runtime-build-package.json`,
    `${candidateDirectory}/runtime-build-pnpm-lock.yaml`,
    `${candidateDirectory}/css-properties-source.patch`,
    `${candidateDirectory}/rspack-parallel-source.patch`,
  ];
  /** @param {Entry[]} entries @param {string[]} expected */
  const verify = (entries, expected) => {
    assert.deepEqual(
      entries.map(entry => entry.path).sort(),
      [...expected].sort(),
      'Octane 0.20.0 handoff must bind the exact files',
    );
    for (const entry of entries) {
      const bytes = fs.readFileSync(path.join(root, entry.path));
      assert.equal(bytes.length, entry.bytes, `Handoff size: ${entry.path}`);
      assert.equal(
        sha256(bytes),
        entry.sha256,
        `Handoff digest: ${entry.path}`,
      );
    }
  };
  verify(receipt.inputs, expectedInputs);
  verify(receipt.patches, runtimePaths);
  return Object.fromEntries(
    receipt.patches.map(({ path, sha256 }) => [path, sha256]),
  );
}

export function completedRecipes({ root = repo } = {}) {
  const selected = octaneRecipeInputs(root);
  /** @type {Parameters<typeof qualifyRouterSource>[0]['provenance'] & {package:string,version:string,patchSha256:string,upstreamNpmIntegrity:string,upstreamCommit:string,sourceArchiveSha512:string,licenseSha256:string}} */
  const provenance = JSON.parse(
    fs.readFileSync(
      root === repo
        ? routerProvenancePath
        : path.join(
            root,
            'scripts/ultramodern-renderers/router-corrections/provenance.json',
          ),
      'utf8',
    ),
  );
  assert.equal(provenance.package, '@tanstack/router-core');
  assert.equal(provenance.version, nativeProtocol.cohort[provenance.package]);
  assert.equal(
    provenance.patchSha256,
    routerPatch,
    'Router provenance is not the reviewed owning build',
  );
  const { adapter } = selected;
  assert.equal(adapter.version, nativeProtocol.cohort[adapter.name]);
  /** @type {Record<typeof adapterName|'@tanstack/router-core',PackageRecipe>} */
  const packages = {
    '@tanstack/router-core': {
      patchPath: path.join(
        root,
        'patches/@tanstack__router-core@1.171.39.patch',
      ),
      patchSha256: routerPatch,
      upstream: {
        request:
          'https://registry.npmjs.org/@tanstack/router-core/-/router-core-1.171.39.tgz',
        integrity: provenance.upstreamNpmIntegrity,
        repository: 'TanStack/router',
        commit: provenance.upstreamCommit,
        sourceArchiveIntegrity: `sha512-${Buffer.from(provenance.sourceArchiveSha512, 'hex').toString('base64')}`,
        licenseSha256: provenance.licenseSha256,
      },
    },
    [adapterName]: {
      patchPath: path.join(root, selected.adapterPath),
      patchSha256: selected.adapterPatch,
      upstream: {
        request: adapter.url,
        integrity: adapter.integrity,
        repository: 'octanejs/octane',
        commit: selected.commit,
        sourceArchiveIntegrity: selected.archiveIntegrity,
        licenseSha256: owningLicenses[adapter.name],
      },
    },
  };
  for (const [name, item] of Object.entries(packages))
    assert.equal(
      sha256(fs.readFileSync(item.patchPath)),
      item.patchSha256,
      `${name}: canonical patch differs from owning qualified recipe`,
    );
  return { packages, provenance };
}

/** Both runtime packages form a closed source-qualified pair, never a registry fallback.
 * @param {{completed:ReturnType<typeof completedRecipes>,runtime:{packages:Record<string,PackageRecipe>,qualifySource:(options:Qualification)=>Promise<unknown>,qualifyPacked:(options:Qualification & {directory:string})=>Promise<unknown>},root?:string,qualifyRouter?:typeof qualifyRouterSource,qualifyAdapter?:typeof qualifyAdapterSource}} options
 */
export function composeRecipe({
  completed,
  runtime,
  root = repo,
  qualifyRouter = qualifyRouterSource,
  qualifyAdapter = qualifyAdapterSource,
}) {
  assert(
    runtime,
    'Native release recipe pending: missing exact octane/Rspack production pair and owning qualification hooks',
  );
  assert.deepEqual(Object.keys(runtime.packages).sort(), [
    '@octanejs/rspack-plugin',
    'octane',
  ]);
  assert.equal(typeof runtime.qualifySource, 'function');
  assert.equal(typeof runtime.qualifyPacked, 'function');
  const selected = octaneRecipeInputs(root);
  for (const [name, item] of Object.entries(runtime.packages)) {
    const original = selected.runtime.find(input => input.name === name);
    assert(original);
    assert.equal(
      item.upstream.request,
      original.url,
      `${name}: another upstream package request`,
    );
    assert.equal(
      item.upstream.integrity,
      original.integrity,
      `${name}: another upstream package archive`,
    );
    assert.equal(item.upstream.repository, 'octanejs/octane');
    assert.equal(
      item.upstream.commit,
      selected.commit,
      'Runtime source differs from adapter/compiler source cohort',
    );
    assert.equal(
      item.upstream.sourceArchiveIntegrity,
      selected.archiveIntegrity,
    );
    assertOwningLicense(name, item.upstream.licenseSha256);
    assert.equal(
      sha256(fs.readFileSync(item.patchPath)),
      item.patchSha256,
      'Runtime canonical patch differs from handoff',
    );
  }
  const packages = { ...completed.packages, ...runtime.packages };
  for (const [name, item] of Object.entries(packages))
    assertOwningLicense(name, item.upstream.licenseSha256);
  /** @param {Qualification} options */
  const own = async ({ workDirectory, directory }) => {
    const router = await qualifyRouter({
      item: packages['@tanstack/router-core'],
      provenance: completed.provenance,
      workDirectory,
      packedDirectory: directory,
    });
    const adapter = await qualifyAdapter({
      item: packages[adapterName],
      workDirectory,
      packedDirectory: directory,
    });
    return {
      '@tanstack/router-core': router,
      '@octanejs/tanstack-router': adapter,
    };
  };
  const recipe = {
    packages,
    /** @param {Pick<Work,'workDirectory'> & {directory?:string|undefined}} options */
    async qualifySource(options) {
      assert(options.workDirectory);
      const work = { ...options, workDirectory: options.workDirectory };
      const runtimeEvidence = await runtime.qualifySource(work);
      assert(runtimeEvidence && typeof runtimeEvidence === 'object');
      exactKeys(
        runtimeEvidence,
        ['octane', '@octanejs/rspack-plugin'],
        'runtime owning qualification cohort',
      );
      const evidence = { ...(await own(work)), ...runtimeEvidence };
      verifySourceQualification({
        protocol: nativeProtocol,
        recipe,
        evidence,
      });
      return evidence;
    },
    /** @param {Pick<Work,'workDirectory'> & {directory:string}} options */
    async qualifyPacked(options) {
      assert(options.workDirectory);
      const work = { ...options, workDirectory: options.workDirectory };
      // Qualification job rebuilds and runs owning suites against the actual
      // downloaded archives; reconstruct alone is not source qualification.
      await own(work);
      await runtime.qualifyPacked(work);
    },
  };
  validateRecipe({ protocol: nativeProtocol, recipe });
  return recipe;
}
/** Active production inputs from authenticated runtime handoff 52806458629/1. */
export function runtimeRecipes(
  { root = repo } = {},
  { pairQualifier = qualifyRuntimePairSource } = {},
) {
  const selected = octaneRecipeInputs(root);
  const verify = () => verifyCandidateHandoff(root, selected.runtimePaths);
  const patchDigests = verify();
  const entries = Object.fromEntries(
    runtimePairNames.map((name, index) => {
      const input = selected.runtime.find(item => item.name === name);
      assert(input);
      assert.equal(input.version, nativeProtocol.cohort[name]);
      const relative = selected.runtimePaths[index];
      assert(relative);
      const patchSha256 = patchDigests[relative];
      assert(patchSha256);
      return [
        name,
        {
          patchPath: path.join(root, relative),
          patchSha256,
          upstream: {
            request: input.url,
            integrity: input.integrity,
            repository: 'octanejs/octane',
            commit: selected.commit,
            sourceArchiveIntegrity: selected.archiveIntegrity,
            licenseSha256: owningLicenses[name],
          },
        },
      ];
    }),
  );
  const { octane, '@octanejs/rspack-plugin': plugin } = entries;
  assert(octane && plugin);
  const packages = { octane, '@octanejs/rspack-plugin': plugin };
  // One owning build qualifies both packages; running it per package repeated
  // the entire source, build, packed and reconstruction pipeline.
  /** @param {Qualification} options */
  const qualify = async ({ directory, workDirectory }) => {
    assert.deepEqual(verify(), patchDigests);
    const evidence = await pairQualifier({
      items: packages,
      workDirectory,
      packedDirectory: directory,
    });
    assert.deepEqual(verify(), patchDigests);
    return evidence;
  };
  return { packages, qualifySource: qualify, qualifyPacked: qualify };
}
export function releaseRecipe({ root = repo } = {}) {
  const runtime = runtimeRecipes({ root });
  return composeRecipe({
    root,
    completed: completedRecipes({ root }),
    runtime,
  });
}
