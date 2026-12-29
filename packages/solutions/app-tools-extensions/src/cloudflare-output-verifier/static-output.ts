import { isDeepStrictEqual } from 'node:util';
import {
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  DELIVERY_UNIT_IDENTITY_FIELDS,
  ULTRAMODERN_BUILD_ARTIFACT_FILE,
  validateRendererProfileCompatibility,
} from '@modern-js/backend-federation-contracts';
import { upath as path } from '@modern-js/utils';
import { uncompressedPath } from '../cloudflare/browser-assets';
import {
  MODULE_FEDERATION_MANIFEST_FILE,
  OUTPUT_PACKAGE_FILE,
  PUBLIC_ASSETS_DIRECTORY,
  ROUTE_SPEC_OUTPUT,
  SERVER_BUNDLE_DIRECTORY,
  WORKER_BUNDLE_DIRECTORY,
  WORKER_ENTRY,
  WORKER_MANIFEST,
  WRANGLER_CONFIG_FILE,
} from '../cloudflare/constants';
import { assertStaticDocumentUrls } from '../cloudflare/static-capabilities';
import type { CloudflareOutputPlan } from '../cloudflare-output-plan';
import {
  readStaticDocuments,
  type StaticDocument,
} from '../deploy-output/static-documents';
import { resolveBrowserFederationDemand } from '../module-federation-config/demand';
import {
  collectFiles,
  pathPresent,
  readJson,
} from '../release-envelope/framework-files';
import {
  MICROVERTICAL_RELEASE_ENVELOPE_PATH,
  MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH,
  verifyCloudflareReleaseEnvelopeStaging,
} from '../release-envelope/framework-output';
import { assertPrivacy } from '../release-envelope/framework-staging';
import { MICROVERTICAL_RELEASE_ENVELOPE_KIND } from '../release-envelope/types';
import type { CloudflareDeliveryUnitIdentity } from './identity';
import { addIssue, type CloudflareOutputVerifierIssue } from './issues';

// These deployment controls could replace dispatch or hide verified documents
// even if wrangler.json and the private SSG evidence were left untouched.
const forbiddenPublicFiles = new Set(
  [
    '_worker.js',
    '_routes.json',
    '_redirects',
    '.assetsignore',
    WRANGLER_CONFIG_FILE,
    OUTPUT_PACKAGE_FILE,
    path.basename(WORKER_MANIFEST),
    path.basename(MICROVERTICAL_RELEASE_ENVELOPE_PATH),
    path.basename(MICROVERTICAL_RELEASE_IDENTITY_CARRIERS_PATH),
    BACKEND_FEDERATION_MANIFEST_FILE,
    BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  ].map(file => file.toLowerCase()),
);

function verifyStaticRelease(
  issues: CloudflareOutputVerifierIssue[],
  root: string,
  declared?: CloudflareDeliveryUnitIdentity,
) {
  const file = path.join(root, MICROVERTICAL_RELEASE_ENVELOPE_PATH);
  return Promise.all([
    pathPresent(path.dirname(file)),
    pathPresent(
      path.join(root, PUBLIC_ASSETS_DIRECTORY, ULTRAMODERN_BUILD_ARTIFACT_FILE),
    ),
  ]).then(([hasRelease, hasBuild]) => {
    if (declared === undefined && !hasRelease && !hasBuild) return;
    return verifyCloudflareReleaseEnvelopeStaging(root, 'assets-only')
      .then(envelope => {
        if (
          envelope?.kind !== MICROVERTICAL_RELEASE_ENVELOPE_KIND ||
          envelope.ui === undefined ||
          envelope.surfaces.staticDocuments?.mode !== 'assets-only' ||
          envelope.surfaces.staticDocuments.phase !== 'staged' ||
          envelope.surfaces.apiBackend.length > 0 ||
          envelope.surfaces.ssr.length > 0
        ) {
          throw new Error(
            'Cloudflare assets-only requires a staged UI-only static document release.',
          );
        }
        if (declared === undefined) return;
        const drift = (field: string) =>
          addIssue(issues, {
            code: 'delivery-unit-drift',
            message: `Cloudflare assets-only release ${field} must match the declared UI-only delivery unit.`,
            path: file,
          });
        const { surfaces } = declared;
        const ui = surfaces?.ui;
        if (
          surfaces !== undefined &&
          (ui?.surface !== 'ui' || surfaces.api !== undefined)
        )
          drift('surfaces');
        for (const field of DELIVERY_UNIT_IDENTITY_FIELDS) {
          if (
            envelope.identity[field] !== declared[field] ||
            (ui !== undefined && ui[field] !== declared[field])
          )
            drift(field);
        }
        if (ui?.rendererIdentity !== undefined) {
          if (
            !isDeepStrictEqual(
              ui.rendererIdentity,
              envelope.ui.rendererIdentity,
            )
          )
            drift('rendererIdentity');
          if (!isDeepStrictEqual(ui.routerBindings, envelope.ui.routerBindings))
            drift('routerBindings');
          if (
            validateRendererProfileCompatibility(
              ui.rendererProfile,
              envelope.ui.rendererProfile,
            ).errors.length > 0
          )
            drift('rendererProfile');
        }
      })
      .catch((error: unknown) => {
        addIssue(issues, {
          code: hasRelease ? 'invalid-release' : 'missing-delivery-unit',
          message: error instanceof Error ? error.message : String(error),
          path: file,
        });
      });
  });
}

export function verifyStaticOutput(
  issues: CloudflareOutputVerifierIssue[],
  plan: Extract<CloudflareOutputPlan, { mode: 'assets-only' }>,
  declared?: CloudflareDeliveryUnitIdentity,
) {
  const { outputDirectory: root, mode } = plan;
  const documents = readStaticDocuments(root, mode)
    .then(evidence => {
      if (evidence?.complete !== true) {
        throw new Error(
          'Cloudflare assets-only requires complete private route.json.ssg evidence without skipped, unresolved or live routes.',
        );
      }
      return evidence.documents;
    })
    .catch((error: unknown): readonly StaticDocument[] => {
      addIssue(issues, {
        code: 'invalid-static-output',
        message: error instanceof Error ? error.message : String(error),
        path: path.join(root, ROUTE_SPEC_OUTPUT),
      });
      return [];
    });

  const forbidden = [
    WORKER_ENTRY,
    WORKER_MANIFEST,
    OUTPUT_PACKAGE_FILE,
    WORKER_BUNDLE_DIRECTORY,
    SERVER_BUNDLE_DIRECTORY,
    'server/worker',
    'server/bundles',
    'server/package.json',
  ];
  const checkForbidden = (file: string) => {
    const target = path.join(root, file);
    return pathPresent(target).then(present => {
      if (present) {
        addIssue(issues, {
          code: 'invalid-static-output',
          message: `Cloudflare assets-only output must not contain ${file}.`,
          path: target,
        });
      }
    });
  };
  const checkInventory = (pages: readonly StaticDocument[]) =>
    collectFiles(root)
      .then(entries => {
        const files = new Set(entries);
        assertStaticDocumentUrls(pages, files);
        const manifest = `${PUBLIC_ASSETS_DIRECTORY}/${MODULE_FEDERATION_MANIFEST_FILE}`;
        const input = files.has(manifest)
          ? readJson(path.join(root, manifest))
          : Promise.resolve(undefined);
        return input.then(config => {
          const { producer } = resolveBrowserFederationDemand({ config });
          assertPrivacy(files, mode, producer);
          for (const file of files) {
            if (!file.startsWith(`${PUBLIC_ASSETS_DIRECTORY}/`)) continue;
            const name = uncompressedPath(
              file.slice(PUBLIC_ASSETS_DIRECTORY.length + 1),
            );
            if (forbiddenPublicFiles.has(name.toLowerCase())) {
              throw new Error(
                `Cloudflare assets-only must not publish ${file}.`,
              );
            }
          }
        });
      })
      .catch((error: unknown) => {
        addIssue(issues, {
          code: 'public-output-leak',
          message: error instanceof Error ? error.message : String(error),
          path: plan.paths.publicAssets,
        });
      });
  return documents
    .then(pages =>
      Array.fromAsync(forbidden, checkForbidden).then(() =>
        checkInventory(pages),
      ),
    )
    .then(() => verifyStaticRelease(issues, root, declared));
}
