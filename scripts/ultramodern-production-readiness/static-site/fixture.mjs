import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createPnpmDlxArgs,
  resolveCreatePackage,
} from '../published-create-proof/package-cohort.mjs';
import { run } from '../published-create-proof/process.mjs';
import { createWorkspace } from '../published-create-proof/workspace.mjs';
import { alternates, pages, siteOrigin } from './pages.mjs';

/**
 * @typedef {Parameters<typeof resolveCreatePackage>[0]} Release
 * @typedef {import('./pages.mjs').Hydration} Hydration
 * @typedef {{hydration?: Hydration, mode?: 'worker' | 'assets-only', htmlHandling?: 'none'}} Variant
 */

/**
 * Leave the generated workspace untouched for the initial root build.
 * @param {{projectDir: string, release: Release, env: NodeJS.ProcessEnv}} options
 */
export function generateStaticSite({ projectDir, release, env }) {
  const producer = resolveCreatePackage(release);
  createWorkspace(
    path.dirname(projectDir),
    path.basename(projectDir),
    producer,
    env,
  );
  run(
    'pnpm',
    createPnpmDlxArgs(
      producer,
      ['website', '--vertical', '--preset=ui-only', '--lang', 'en'],
      env,
    ),
    { cwd: projectDir, env },
  );
}

/** @param {import('./pages.mjs').Page} page */
function pageSource(page) {
  const { cs, en } = alternates(page);
  const root = page.path === '/';
  const src = '../'.repeat(page.path.split('/').length - 1);
  const links = pages
    .filter(other => other.path !== page.path)
    .map(other =>
      root && other.path === '/en/blog/hello/'
        ? `<Link to="/en/blog/hello" reloadDocument data-testid="read-post">${other.heading}</Link>`
        : `<a href="${other.path}">${other.heading}</a>`,
    );
  return `import { Helmet } from '@modern-js/runtime/head';
${root ? "import { Link } from '@modern-js/plugin-tanstack/runtime';\n" : ''}import { useState } from 'react';
import '${src}static-site.css';

export default function Page() {
  const [count, setCount] = useState(0);
  return (
    <main className="static-site">
      <Helmet htmlAttributes={{ lang: '${page.lang}' }}>
        <title>${page.title}</title>
        <meta name="description" content="${page.description}" />
        <link rel="icon" href="data:," />
        <link rel="canonical" href="${siteOrigin}${page.path}" />
        <link rel="alternate" hrefLang="cs" href="${cs}" />
        <link rel="alternate" hrefLang="en" href="${en}" />
      </Helmet>
      <h1>${page.heading}</h1>
      <p>${page.description}</p>
      <button type="button" data-testid="counter" onClick={() => setCount(n => n + 1)}>{count}</button>
      <nav>
        ${links.join('\n        ')}
      </nav>
    </main>
  );
}
`;
}

/**
 * Apply the fixture only to a freshly generated React producer. Keep the
 * generated layout, locale resources, workspace preset and both MF exposes.
 * Reuse writeVariant between builds without accumulating config or plugins.
 * @param {{projectDir: string, release: Pick<Release, 'aliases' | 'release'>} & Variant} options
 */
export function configureStaticSite({ projectDir, release, ...variant }) {
  const appDir = path.join(projectDir, 'verticals/website');
  const manifestPath = path.join(appDir, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.modernjs.appId, 'website');
  assert.equal(manifest.modernjs.role, 'module-federation-remote');
  assert.equal(manifest.modernjs.apiRuntime, undefined);
  assert.deepEqual(Object.keys(manifest.exports).sort(), [
    './Route',
    './Widget',
  ]);
  const plugin = '@modern-js/plugin-ssg';
  const target = release.aliases[plugin];
  assert(
    target && target !== plugin,
    'Candidate must include the fork plugin-ssg',
  );
  manifest.devDependencies[plugin] = `npm:${target}@${release.release.version}`;

  const configPath = path.join(appDir, 'modern.config.ts');
  const config = fs.readFileSync(configPath, 'utf8');
  assert.match(config, /presetUltramodernWorkspace\(/u);
  assert.match(config, /renderer:\s*['"]react['"]/u);
  assert.match(config, /tanstackRouterPlugin\(\)/u);
  assert.match(config, /localePathRedirect:\s*true/u);
  assert.match(config, /\bplugins:\s*\[/u);
  assert.match(config, /moduleFederationPlugin\(\)/u);
  const routes = path.join(appDir, 'src/routes');
  // Replace both dynamic sample pages. The widget's SSR endpoint needs a
  // request; its browser expose and the route metadata are separate inputs.
  const demo = path.join(routes, '[lang]/page.tsx');
  const fragment = path.join(routes, '[lang]/_mf/fragment/widget/page.tsx');
  assert.match(fs.readFileSync(demo, 'utf8'), /WebsiteHome/u);
  assert.match(
    fs.readFileSync(fragment, 'utf8'),
    /useDistributedSsrFragmentProps/u,
  );
  fs.unlinkSync(demo);
  fs.unlinkSync(fragment);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(
    path.join(appDir, 'src/static-site.css'),
    '.static-site { --website-accent: #186545; color: var(--website-accent); }\n',
  );
  fs.writeFileSync(
    path.join(appDir, 'site-not-found.html'),
    '<!doctype html><title>404</title><h1>Page not found in the Prague notebook</h1>',
    { flag: 'wx' },
  );
  // Change only configuration between builds, never the React tree.
  for (const page of pages) {
    const directory = path.join(routes, page.path);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'page.tsx'), pageSource(page), {
      flag: 'wx',
    });
  }

  /** @param {Variant} options */
  function writeVariant({
    hydration = 'default',
    mode = 'worker',
    htmlHandling,
  } = {}) {
    assert(['default', 'mixed', 'none'].includes(hydration));
    assert(mode === 'worker' || mode === 'assets-only');
    assert(
      htmlHandling === undefined ||
        (mode === 'worker' && htmlHandling === 'none'),
    );
    const worker =
      mode === 'assets-only'
        ? {
            mode,
            publicAssets: [{ from: 'site-not-found.html', to: '404.html' }],
            wrangler: {
              env: {
                custom404: { assets: { not_found_handling: '404-page' } },
              },
            },
          }
        : {
            ssr: false,
            ...(htmlHandling && {
              wrangler: { assets: { html_handling: htmlHandling } },
            }),
          };
    const ssg =
      hydration === 'default'
        ? true
        : hydration === 'none'
          ? { hydrate: false }
          : {
              routes: pages.map(page => ({
                url: page.path,
                ...(page.path === '/en/blog/hello/' && { hydrate: false }),
              })),
            };
    const source = config
      .replace(/localePathRedirect:\s*true/u, 'localePathRedirect: false')
      .replace(
        /\bplugins:\s*\[/u,
        `output: { ssg: ${JSON.stringify(ssg)} },
      deploy: { worker: ${JSON.stringify(worker)} },
      plugins: [`,
      )
      .replace(
        'moduleFederationPlugin()',
        'moduleFederationPlugin(), ssgPlugin()',
      );
    fs.writeFileSync(
      configPath,
      `import { ssgPlugin } from '${plugin}';\n${source}`,
    );
  }
  writeVariant(variant);
  return { appDir, writeVariant };
}
