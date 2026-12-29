# `@modern-js/app-tools-extensions`

Fork-owned UltraModern.js app tooling for Cloudflare delivery, output verification, and release-envelope identity enforcement.

The package is composed into upstream app-tools through existing deploy/plugin extension seams. It must not depend on `@modern-js/app-tools`.

## Compiler platforms

UltraModern's bundled compiler supports macOS on Apple Silicon **M3 or newer**,
Linux x64/arm64 with **glibc 2.39 or newer** (Ubuntu 24.04 and equivalents), and
Windows x64. Intel Macs and x64 Node under Rosetta are unsupported and fail
before compiler selection; there is no Intel fallback. Use native arm64 Node on
a supported Mac.

The macOS release runner is checked for M3-or-newer hardware before building.
The arm64 payload is not a CPU-generation detector: M1/M2 machines are outside
the support policy, not claimed to be rejected by an instruction-set check.
Release compiler builds use Depot on Ubuntu 24.04, which is this repository's
minimum. The Linux binaries therefore carry a glibc 2.39 baseline and do not
run on Ubuntu 22.04 or any older Linux of equivalent vintage.

## Deployment targets

The app's `.output/node`, `.output/cloudflare` and `.output/ghPages`
directories are independent. Start Node with `node .output/node/index.js`.
For Cloudflare, point Wrangler at `.output/cloudflare/wrangler.json`; publish
only the asset directory it names, never the private release or route records.

`deploy.worker.mode` defaults to `'worker'`. Worker SSR renders live requests;
`deploy.worker.ssr: false` disables request SSR but keeps `server/index.mjs`,
the `ASSETS` binding and `run_worker_first: true`. To omit the Worker, choose
`deploy.worker.mode: 'assets-only'` for a completely prerendered UI. It rejects
SSR, BFF/API, middleware, bindings, fragments and request-time locale redirects.
Set `localePathRedirect: false` in i18n locale detection for this mode.

Assets-only uses directory indexes (`html_handling: 'auto-trailing-slash'`).
Unknown URLs return 404 by default (`not_found_handling: 'none'`); there is
no SPA fallback. Setting `deploy.worker.wrangler.assets.not_found_handling`
to `'404-page'` requires an app-provided `.output/cloudflare/public/404.html`.
Declare the file through `deploy.worker.publicAssets` rather than editing
the output.

The generated `public/_headers` applies security headers, CSP, asset CORS
and host-specific preview `noindex`. The default global rule and five
preview rules leave **94 asset selectors** under Wrangler's 100-rule limit
(2,000 characters per line). `deploy.worker.security.noindex.previewHostnames`
accepts exact hosts only, without schemes, ports or wildcards. Unsupported
dynamic policies, conflicting files and limits fail the build; use Worker
delivery for these cases. See the [React site example](../../../docs/ultramodern-native-workflows.md#prerender-a-react-site).

## Source maps

Production builds emit hidden JavaScript source maps: no served file points at
them. Cloudflare output keeps those maps, and their `.gz`/`.br` copies, out of
`.output/cloudflare/public`, so they are never uploaded as Worker Static Assets. To debug a
release, use the maps in that build's `dist` directory; the build's release
envelope records their digests. Archive `dist` if you need them after CI ends.

To publish maps, set `output.sourceMap: true` or `{ js: 'source-map' }`. The
served files then carry a `sourceMappingURL`, and referenced maps stay public.
Files an app places in `config/public` or declares through
`deploy.worker.publicAssets` are never filtered. The Node deploy output is
unaffected.

## Private origins and module-scope bindings

Private origins behind a Cloudflare Tunnel are first-class on
`deploy.worker.vpcServices` (`{ binding, serviceId, prefix? }`). Modern.js
writes them to `wrangler.json` as `vpc_services` (top level and every
`wrangler.env.<name>`, because Wrangler bindings are not inherited), and a
binding with `prefix`
is dispatched with `env[binding].fetch(request)` like a prefixed
`deploy.worker.services` entry. A VPC binding name may not reuse any other
Worker binding: any `binding` field or array-entry `name` in the Wrangler
config (`ASSETS`, services, D1, KV, Hyperdrive, queue producers, Durable
Objects, `send_email`, rate limits, …), including each `wrangler.env.<name>`'s
own bindings, or a `vars` key. A VPC prefix must be a decoded path starting with `/` that URL parsing keeps unchanged (no query, fragment,
`.` or `..` segments), and may not overlap, even as a percent-encoded alias, the
Effect BFF prefix or any other routed prefix (the worker decodes the request
path, dispatches the BFF first, matches path segments and takes the first
match),
and the typed option excludes a raw `wrangler.vpc_services`.

Code that needs a binding outside the request handler, such as a Hyperdrive
connection string or a VPC fetcher, imports `env` from `cloudflare:workers`,
which worker bundles externalize like `cloudflare:sockets`.
