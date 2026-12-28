import assert from 'node:assert/strict';
import { artifactPolicy } from './protocol.mjs';

/**
 * @typedef {ReturnType<typeof import('./protocol.mjs').bindArtifactProtocol>} Protocol
 * @typedef {{source:string, tag:string, runId:number, runAttempt:number, workflow:string, repository:string, repositoryId:number}} Producer
 * @typedef {{request:string, integrity:string}} Pin
 * @typedef {Pin & {version:string, upstream:object, patchSha256:string}} Package
 * @typedef {{protocol:string, producer:Producer, packages:Record<string,Package>}} Manifest
 * @typedef {Manifest & {manifest:Pin}} Descriptor
 * @typedef {{fetchArtifact?:(url:string, init:RequestInit)=>Promise<Response>, signal?:AbortSignal|null|undefined}} Transfer
 * @typedef {(route:string)=>Promise<unknown>} Reader
 * @typedef {{id:number,name:string,digest:string,browser_download_url:string,state:string}} Asset
 * @typedef {{id?:number, draft:boolean, assets:Asset[], html_url:string, tag_name:string,target_commitish:string,prerelease:boolean,body:string}} Release
 */

/** @param {unknown} value @returns {asserts value is Record<string,unknown>} */
export function assertRecord(value) {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
}

/** @param {unknown} ref @param {Producer} producer */
export function verifyRef(ref, producer) {
  assertRecord(ref);
  assert.equal(ref['ref'], `refs/tags/${producer.tag}`);
  const target = ref['object'];
  assertRecord(target);
  assert.equal(target['type'], 'commit');
  assert.equal(target['sha'], producer.source);
}

/**
 * @template {Parameters<typeof fetch>[0]} T
 * @param {T} url
 * @param {{fetchArtifact?:(url:T, init:RequestInit)=>Promise<Response>,signal?:AbortSignal|null|undefined,limit?:number,headers?:HeadersInit}} options
 */
export async function readBytes(
  url,
  { fetchArtifact = fetch, signal, limit = 128 * 1024 * 1024, headers } = {},
) {
  const response = await fetchArtifact(url, {
    ...(signal === undefined ? {} : { signal }),
    ...(headers === undefined ? {} : { headers }),
  });

  const chunks = [];
  let size = 0;
  // Enforce the limit while streaming, not after allocating the whole response.
  try {
    assert(response.ok, `Native transport HTTP ${response.status}: ${url}`);
    assert(response.body !== null, 'Missing native transport body');
    for await (const chunk of response.body) {
      size += chunk.length;
      assert(size <= limit, 'Native transport size limit exceeded');
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    await response.body?.cancel?.().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks);
}
/**
 * @param {Transfer & {protocol:Protocol,token?:string|null|undefined}} options
 */
export function githubReader({
  protocol,
  token,
  fetchArtifact = fetch,
  signal,
}) {
  artifactPolicy(protocol);
  const { repository, repositoryId } = protocol;
  /** @param {string} route */
  return async route => {
    assert(
      route.startsWith(`/repos/${repository}/`) ||
        route === `/repositories/${repositoryId}`,
      'Untrusted GitHub API route',
    );
    return JSON.parse(
      (
        await readBytes(`https://api.github.com${route}`, {
          fetchArtifact,
          signal,
          limit: 4 * 1024 * 1024,
          headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(typeof token === 'string' && token.length > 0
              ? { Authorization: `Bearer ${token}` }
              : {}),
          },
        })
      ).toString('utf8'),
    );
  };
}
/**
 * @param {{protocol:Protocol, producer:Producer, readGithub:Reader, publishing?:boolean}} options
 */
export async function verifySource({
  protocol,
  producer,
  readGithub,
  publishing = false,
}) {
  artifactPolicy(protocol);
  const { repository, repositoryId } = protocol;
  const base = `/repos/${repository}`;
  const repo = await readGithub(`/repositories/${repositoryId}`);
  assertRecord(repo);
  assert.equal(repo['id'], repositoryId);
  assert.equal(repo['full_name'], repository);
  const run = await readGithub(
    `${base}/actions/runs/${producer.runId}/attempts/${producer.runAttempt}`,
  );
  assertRecord(run);
  assert.equal(run['id'], producer.runId);
  assert.equal(run['run_attempt'], producer.runAttempt);
  assertRecord(run['repository']);
  assert.equal(run['repository']['id'], repositoryId);
  assert.equal(run['repository']['full_name'], repository);
  assertRecord(run['head_repository']);
  assert.equal(run['head_repository']['id'], repositoryId);
  assert.equal(run['head_repository']['full_name'], repository);
  assert.equal(run['head_sha'], producer.source);
  assert.equal(run['path'], producer.workflow);
  assert.equal(run['event'], 'workflow_dispatch');
  assert.equal(run['head_branch'], 'main-ultramodern');
  assertRecord(run['actor']);
  assert.equal(run['actor']['login'], 'BleedingDev');
  assertRecord(run['triggering_actor']);
  assert.equal(run['triggering_actor']['login'], 'BleedingDev');
  assert.equal(run['status'], publishing ? 'in_progress' : 'completed');
  assert.equal(run['conclusion'], publishing ? null : 'success');
  const jobs = await readGithub(
    `${base}/actions/runs/${producer.runId}/attempts/${producer.runAttempt}/jobs?per_page=100`,
  );
  assertRecord(jobs);
  assert(Array.isArray(jobs['jobs']));
  assert.equal(
    jobs['total_count'],
    jobs['jobs'].length,
    'Job inventory must not be truncated',
  );
  const inventory = jobs['jobs'].map((/** @type {unknown} */ job) => {
    assertRecord(job);
    return job;
  });
  for (const name of ['produce', 'qualify']) {
    const matches = inventory.filter(job => job['name'] === name);
    assert.equal(matches.length, 1, `Missing or ambiguous ${name} job`);
    const job = matches[0];
    assert(job !== undefined);
    assert.equal(job['head_sha'], producer.source);
    assert.equal(job['status'], 'completed');
    assert.equal(job['conclusion'], 'success');
  }
}
/**
 * @param {{protocol:Protocol,descriptor:Descriptor}} options
 */
export const releaseBody = ({ protocol, descriptor }) =>
  `${artifactPolicy(protocol).releaseTitle}\nsource=${descriptor.producer.source}\nrun=${descriptor.producer.runId}\nattempt=${descriptor.producer.runAttempt}\nmanifest=${descriptor.manifest.integrity}\n`;
/** @param {unknown} release @returns {asserts release is Release} */
function assertRelease(release) {
  assertRecord(release);
  if ('id' in release)
    assert(
      typeof release['id'] === 'number' &&
        Number.isSafeInteger(release['id']) &&
        release['id'] > 0,
    );
  assert(
    typeof release['draft'] === 'boolean' &&
      typeof release['prerelease'] === 'boolean',
  );
  for (const key of ['html_url', 'tag_name', 'target_commitish', 'body'])
    assert.equal(typeof release[key], 'string');
  assert(Array.isArray(release['assets']));
  for (const asset of release['assets']) {
    assertRecord(asset);
    for (const key of ['name', 'digest', 'browser_download_url', 'state'])
      assert.equal(typeof asset[key], 'string');
    assert(
      typeof asset['id'] === 'number' &&
        Number.isSafeInteger(asset['id']) &&
        asset['id'] > 0,
    );
  }
}
/**
 * @param {{protocol:Protocol,release:unknown,descriptor:Descriptor,draft?:boolean,partial?:boolean}} options
 */
export function verifyRelease({
  protocol,
  release,
  descriptor,
  draft = false,
  partial = false,
}) {
  artifactPolicy(protocol);
  const { repository, manifestFilename, assetFilename, cohort } = protocol;
  protocol.validateDescriptor(descriptor);
  const { producer, packages } = descriptor;
  assertRelease(release);
  assert.equal(release.tag_name, producer.tag);
  assert.equal(release.target_commitish, producer.source);
  assert.equal(release.draft, draft);
  assert.equal(release.prerelease, false);
  const releasePrefix = `https://github.com/${repository}/releases/tag/`;
  let urlTag = producer.tag;
  if (draft && release.html_url !== `${releasePrefix}${producer.tag}`) {
    assert(release.id !== undefined);
    assert(release.html_url.startsWith(releasePrefix));
    urlTag = release.html_url.slice(releasePrefix.length);
    // GitHub assigns this placeholder before publishing creates the real tag.
    // The reviewed tag/source/body and all archive identities still bind below.
    assert.match(urlTag, /^untagged-[a-f0-9]{20}$/u);
  }
  assert.equal(release.html_url, `${releasePrefix}${urlTag}`);
  assert.equal(release.body, releaseBody({ protocol, descriptor }));
  const expected = new Set([manifestFilename]);
  for (const [name, item] of Object.entries(packages))
    expected.add(assetFilename(name, item.version));
  const seen = new Set();
  for (const asset of release.assets) {
    assert(
      expected.has(asset.name) && !seen.has(asset.name),
      'Unexpected or duplicate release asset',
    );
    seen.add(asset.name);
    assert.equal(asset.state, 'uploaded');
    assert(
      [producer.tag, urlTag].some(
        tag =>
          asset.browser_download_url ===
          `https://github.com/${repository}/releases/download/${tag}/${asset.name}`,
      ),
      'Release asset URL must use the exact tag or its draft placeholder',
    );
    // GitHub's SHA256 is verified separately against downloaded bytes. It is not SHA512.
    assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/u);
  }
  if (!partial)
    assert.equal(
      seen.size,
      Object.keys(cohort).length + 1,
      'Incomplete native release assets',
    );
  return release;
}
/**
 * @param {Transfer & {protocol:Protocol,descriptor:Descriptor,readGithub?:Reader}} options
 */
export async function authenticateDescriptor({
  protocol,
  descriptor,
  readGithub = githubReader({ protocol }),
  fetchArtifact = fetch,
  signal,
}) {
  artifactPolicy(protocol);
  const {
    validateDescriptor,
    repository,
    integrity,
    manifestBytes,
    manifestFilename,
    sha256,
  } = protocol;
  validateDescriptor(descriptor);
  await verifySource({ protocol, producer: descriptor.producer, readGithub });
  const base = `/repos/${repository}`;
  const ref = await readGithub(
    `${base}/git/ref/tags/${descriptor.producer.tag}`,
  );
  verifyRef(ref, descriptor.producer);
  const response = await readGithub(
    `${base}/releases/tags/${descriptor.producer.tag}`,
  );
  const release = verifyRelease({ protocol, release: response, descriptor });
  const bytes = await readBytes(descriptor.manifest.request, {
    fetchArtifact,
    signal,
    limit: 1024 * 1024,
  });
  assert.equal(
    integrity(bytes),
    descriptor.manifest.integrity,
    'Native manifest integrity mismatch',
  );
  assert.deepEqual(
    bytes,
    manifestBytes({
      protocol: descriptor.protocol,
      producer: descriptor.producer,
      packages: descriptor.packages,
    }),
    'Native manifest must have its canonical producer bytes',
  );
  const manifest = JSON.parse(bytes.toString('utf8'));
  assert.deepEqual(
    manifest,
    {
      protocol: descriptor.protocol,
      producer: descriptor.producer,
      packages: descriptor.packages,
    },
    'Native manifest differs from packed renderer',
  );
  assert.equal(
    release.assets.find(asset => asset.name === manifestFilename)?.digest,
    `sha256:${sha256(bytes)}`,
  );
  return release;
}
