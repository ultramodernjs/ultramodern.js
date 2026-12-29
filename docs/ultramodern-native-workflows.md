# Native UltraModern workflows

Use the exact release selected for your workspace. In the commands below, replace
`<V>` with the published framework version. The public CLI package is
`@bleedingdev/modern-js-ultramodern-create`; a source checkout's package version
is not proof that a release is published.

## Create or add a delivery unit

Create a workspace with its first shell:

```sh
pnpm dlx @bleedingdev/modern-js-ultramodern-create@<V> my-workspace
cd my-workspace
mise install
pnpm install
pnpm check
```

Activate the generated mise environment before running pnpm. Use `.` as the name
to initialize an empty current directory. Keep the versions declared by the
workspace instead of substituting global tool versions.

From an existing workspace root, add a business domain:

```sh
pnpm exec ultramodern-create catalog --vertical
pnpm install
pnpm check
```

An optional `--dry-run` previews a vertical addition. Choose one preset only when
the default full-stack UI and Effect REST API is not appropriate:

| Choice | Flag | Generated unit |
| --- | --- | --- |
| Headless API | `--preset api-only` | API and backend federation, no browser UI or Tailwind |
| UI only | `--preset ui-only` | Routes and components, no API |
| Shared components | `--horizontal-remote` | A UI-only horizontal remote |
| Effect RPC | `--api-protocol rpc` | RPC instead of the default REST API |

A shell composes selected verticals. Business endpoints belong to their vertical.
A headless vertical can coexist with a shell; this preset does not remove the
workspace's shell.

To add another shell, use the existing public API from the installed generator:

```ts
import { addUltramodernShell } from '@modern-js/ultramodern-create/ultramodern-workspace';

addUltramodernShell({
  workspaceRoot: process.cwd(),
  name: 'admin',
  modernVersion: '<V>',
  verticals: ['catalog'],
});
```

`planUltramodernShell` accepts the same input for a preview.
`addUltramodernVertical` accepts `shell: 'shell-admin'` to target that shell.
Neither additional-shell creation nor shell selection has a CLI flag. Install
changed dependencies and run `pnpm check` after applying the API call.

## Edit native application code

Use `Link`, route search validation and `useNavigate` from
`@tanstack/react-router`. Keep search values in the router's `search` object.
For a registered `/$lang/catalog` route, navigation can be written directly:

```tsx
<Link
  to="/$lang/catalog"
  params={{ lang: 'cs' }}
  search={{ q: 'plough' }}
>
  Catalog
</Link>
```

Declare the route's `validateSearch` function and read its validated search data
through the route. Use `useNavigate` for actions that change navigation, such as
clearing a filter. Keep the locale in route parameters. When the application has
translated URL aliases, retain its existing route-owned localization metadata
and the framework's i18n integration. Do not replace translated paths with a
hard-coded prefix rule. The [native navigation fixture](../packages/toolkit/ultramodern-create/tests/fixtures/native-workflows/native-navigation.tsx)
shows a standalone native route tree; generated file-route applications retain
their existing route registration.

Effect REST contracts use `HttpApi`, `HttpApiGroup`, `HttpApiEndpoint` and
`Schema` from `@modern-js/bff-effect/effect-client`. Server handlers use
`Effect`, `HttpApiBuilder.group`, `Layer` and `defineEffectBff` from
`@modern-js/bff-effect/effect-edge`. Compose the handler layer with
`HttpApiBuilder.layer(api).pipe(Layer.provide(handlers))` and pass it to
`defineEffectBff({ api, layer })`. Keep the server module out of browser imports.
The [native API fixture](../packages/toolkit/ultramodern-create/tests/fixtures/native-workflows/native-api.ts)
shows this composition without a local runtime adapter. Common readiness and
error contracts come from `@modern-js/bff-effect/microvertical-api`; business
schemas and handlers remain application code.

For Node-specific API modules, import `defineEffectBff` and framework context
helpers from `@modern-js/bff-effect/effect`. Import `Effect` and `Layer` as
namespaces from `effect/Effect` and `effect/Layer`, and `HttpApiBuilder` from
`effect/http-api`. Keep worker handlers and worker context on
`@modern-js/bff-effect/effect-edge`. Native `@modern-js/plugin-bff/server`
exports Hono APIs.

## Prerender a React site

For a site another app can load, start with a UI-only vertical:

```sh
pnpm exec ultramodern-create website --vertical --preset=ui-only
```

In `verticals/website/package.json`, add this `devDependencies` entry, replacing
`<V>` with the **exact** published version used by the workspace. Run `pnpm install`.

```json
{
  "@modern-js/plugin-ssg": "npm:@bleedingdev/modern-js-plugin-ssg@<V>"
}
```

In `verticals/website`, replace the dynamic sample pages with the two files
below. Remove `src/routes/[lang]/page.tsx` and
`src/routes/[lang]/_mf/fragment/widget/page.tsx`. The latter renders a widget
from request props; it has no static document. Keep the layout, route metadata
and both browser federation exposes. If a shell needs server-rendered widget
fragments, use a live SSR deployment instead.

```tsx
// src/routes/page.tsx
import { Link } from '@modern-js/plugin-tanstack/runtime';

export default function Home() {
  return <Link to="/en/blog/hello" reloadDocument>Read the post</Link>;
}
```

```tsx
// src/routes/en/blog/hello/page.tsx
export default function Post() {
  return <article><h1>Hello</h1><a href="/">Home</a></article>;
}
```

In `modern.config.ts`, keep the existing plugins and the preset's
`{ appId: 'website', from: import.meta.url }` argument. Disable request-time
redirects in the i18n plugin's `localeDetection`:

```diff
+import { ssgPlugin } from '@modern-js/plugin-ssg';
@@
   presetUltramodernWorkspace(
     {
+      output: { ssg: { hydrate: false } },
+      deploy: { worker: { mode: 'assets-only' } },
@@
-            localePathRedirect: true,
+            localePathRedirect: false,
@@
         moduleFederationPlugin(),
+        ssgPlugin(),
```

Run `pnpm build` at the root. The preset uses Node to prerender both pages.
Don't enable `server.ssr` for the same routes. The generated producer
still publishes `./Route`, `./Widget`, its manifest and chunks for the shell.
A direct visit to either page makes **zero JavaScript requests**. Scripts you
author yourself are not stripped. To keep `/` interactive, change `output`:

```diff
-      output: { ssg: { hydrate: false } },
+      output: {
+        ssg: {
+          hydrate: false,
+          routes: [{ url: '/', hydrate: true }, '/en/blog/hello/'],
+        },
+      },
```

Hydration defaults to `true`. A route override wins over the entry setting;
string routes, discovered pages and paths from `ssgParams` inherit it.
TanStack's `reloadDocument` loads the post as a new document rather than
running it inside the hydrated router. The imperative equivalent is
`navigate({ to: '/en/blog/hello', reloadDocument: true })`. The return link
works without JavaScript.

Node serves `/` directly and redirects a known non-root SSG path such as
`/en/blog/hello/?ref=home` to `/en/blog/hello?ref=home` with **308**.

For an independent site outside the topology, omit the federation plugin
and configuration entirely. This plain preset produces no federation
bootstrap, remote entry or manifest:

```ts
import { ssgPlugin } from '@modern-js/plugin-ssg';
import { defineConfig, presetUltramodern } from '@modern-js/ultramodern-app-tools';

export default defineConfig(presetUltramodern({
  renderer: 'react',
  plugins: [ssgPlugin()],
  output: { ssg: { hydrate: false } },
}));
```

### Choose Cloudflare delivery per app

The default `deploy.worker.mode: 'worker'` keeps a Worker with an `ASSETS`
binding. Use Worker SSR for request-time rendering. `deploy.worker.ssr: false`
turns off request rendering **without removing the Worker**. A shell can
still require Worker SSR even when one vertical serves only static pages.

Only `deploy.worker.mode: 'assets-only'` removes the Worker. It implies
`ssr: false` and requires every document to be prerendered, including `/`.
No live API/BFF, middleware, service bindings, fragments, D1, VPC services or
request-time locale redirects can run. Generate the actual locale URLs instead.

Wrangler serves directory indexes with `html_handling: 'auto-trailing-slash'`.
Missing paths return **404** (`not_found_handling: 'none'`), never an SPA
fallback. To use `deploy.worker.wrangler.assets.not_found_handling: '404-page'`,
supply your own `404.html`, for example with
`deploy.worker.publicAssets: [{ from: 'site-not-found.html', to: '404.html' }]`.

The generated `_headers` file preserves security headers, CSP, asset CORS and
`noindex` on workers.dev and local previews, not on production custom domains.
Wrangler allows 100 rules and 2,000 characters per line. One global and five
preview rules leave **94 asset selectors** by default. Each extra rule for
`deploy.worker.security.noindex.previewHostnames` reduces that budget. Use
exact hosts (no wildcards, schemes or ports). Choose a Worker for dynamic
policies or larger rule sets.

## Check and build

| Task | Command | What it covers |
| --- | --- | --- |
| Format edited files | `pnpm format` | Oxfmt formatting |
| Static acceptance | `pnpm check` | Format, lint, types, skills, i18n boundaries, API files, contract and performance checks; configured bridge gates also run |
| Focused API diagnosis | `pnpm api:check` | API files and runtime topology |
| Local React workspace build | `pnpm build` | Compiles to each app's `dist` and checks declarations, federation types and performance; no deploy |
| Preview a local build | `pnpm --filter @<scope>/<unit> serve` | Runs `ultramodern serve` against the compiled app |
| Stage a Node release | `pnpm node:build` | Rebuilds and stages each app in `.output/node`; run `node .output/node/index.js` from that app |
| Cloudflare preview | `pnpm --filter @<scope>/<unit> cloudflare:preview` | Builds that unit, then starts Wrangler with `.output/cloudflare/wrangler.json` |
| Build all Cloudflare units | `pnpm cloudflare:build` | Workspace Cloudflare build and generated output checks |

Run `pnpm check` once after an edit or update. Its API-file and contract stages
already cover the static pipeline, so separate `api:check` and `contract:check`
commands are only needed to isolate a failure. Lint alone does not check the API.
A build and a static check do not start or test running services.

`pnpm install` does not install Git hooks. Opt in with `pnpm hooks:install`
in the workspace's own Git repository. The local `pnpm build` uses topology
ports for unconfigured remotes, so it needs no commit, public URLs or deploy
credentials. Its `workspace` revision cannot be promoted with `--skip-build`,
even from a clean checkout.

For `pnpm node:build` or `pnpm cloudflare:build`, start with a clean commit
and configure each consumed remote's `ULTRAMODERN_PUBLIC_URL_<APP_ID>` or
`VERTICAL_<DOMAIN>_MF_MANIFEST`. Cloudflare can also derive remote origins
from `ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN`. `MODERN_PUBLIC_SITE_URL`
is not a remote manifest address. For example, before building the shell:

```sh
export ULTRAMODERN_PUBLIC_URL_WEBSITE=https://website.example.com
pnpm node:build
```

To preview just the site with Wrangler, run
`pnpm --filter ./verticals/website cloudflare:preview` from that clean checkout.
The app's `.output/node`, `.output/cloudflare` and `.output/ghPages`
directories are independent. Publish only the selected target, never their
parent. Only `.output/cloudflare/public` is public on Cloudflare.
For the local workerd proof, keep `.dev.vars` at the app root, not in the
sealed deployment directory.

For a workspace with APIs, generate the Node federation configuration with
`pnpm node:backend-federation:generate`, start the built units, then run
`pnpm node:proof`. Workspaces without APIs omit the backend proof scripts.
For a live Cloudflare deployment, use `pnpm cloudflare:deploy` with your deployment
credentials and each unit's `ULTRAMODERN_PUBLIC_URL_<APP_ID>`, then run
`pnpm cloudflare:proof --require-public-urls`. Choose the runtime you deploy to;
a preview is not evidence of a successful public deployment.

## Resolve a failure

| Failure | Next action |
| --- | --- |
| Ownership or unsupported-contract conflict | Use the named path or symbol to identify the authored behavior. Keep that behavior and resolve it in the owning framework implementation. |
| API check exit `1` | Fix the reported consumer API diagnostic. |
| API check exit `2` | Fix the analyzer, executable or package-resolution failure, then rerun the check. |
| Cohort, registry or lock failure | Verify the exact target release and registry access. Retry installation after fixing the reported cause. |
| Check or build failure after installation | Use the failing stage's diagnostic; do not suppress the check or add an application compatibility shim. |

For deployment rollback, select a complete previous delivery unit through the
deployment system so its UI, API and static assets retain one identity.

`pnpm exec ultramodern-create ultramodern sync-delivery-unit` explicitly
synchronizes delivery identity from app manifest versions and topology. It can write topology and
`shared/ultramodern-build.{json,ts}`; it is not a routine dependency-update step.
