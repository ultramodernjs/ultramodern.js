import { isDeepStrictEqual } from 'node:util';
import { ROUTE_SPEC_FILE, ROUTE_SPEC_OUTPUT } from '../cloudflare/constants';
import {
  readStaticDocuments,
  staticDocumentPath,
} from '../deploy-output/static-documents';
import { readBrowserExecution } from './browser-output';
import type { ReleaseEnvelopePayload } from './types';

/** Both creation and verification must prove the SSR exemption from the
 * bound route specification, not from a caller's copy of its document list. */
export function verifyStaticSurface(
  root: string,
  { artifacts, surfaces, target }: ReleaseEnvelopePayload,
) {
  if (
    !('staticDocuments' in surfaces) ||
    surfaces.staticDocuments === undefined
  )
    return;
  const { mode, phase, documents, clientExecution, producer, consumer } =
    surfaces.staticDocuments;
  if ((mode === 'node') !== (target === 'node')) {
    throw new Error(
      `surfaces.staticDocuments.mode "${mode}" does not match target "${target}".`,
    );
  }
  const layout = phase === 'build' ? 'dist' : mode;
  const cloudflareOutput = layout === 'worker' || layout === 'assets-only';
  const spec = cloudflareOutput ? ROUTE_SPEC_OUTPUT : ROUTE_SPEC_FILE;
  const route = artifacts.find(file => file.logicalPath === spec);
  if (route?.kind !== 'file' || route.runtime === 'browser') {
    throw new Error(
      `surfaces.staticDocuments requires a bound private file at "${spec}".`,
    );
  }
  const ui = new Set(surfaces.uiClient);
  return readStaticDocuments(root, layout)
    .then(evidence => {
      if (
        evidence?.complete !== true ||
        !isDeepStrictEqual(documents, evidence.documents)
      ) {
        throw new Error(
          'surfaces.staticDocuments must exactly match complete, sorted route.json.ssg evidence without live routes.',
        );
      }
      for (const document of evidence.documents) {
        const file = staticDocumentPath(document, layout);
        if (!ui.has(file)) {
          throw new Error(
            `surfaces.uiClient must bind static document "${file}".`,
          );
        }
      }
      if (
        (producer ||
          consumer ||
          documents.some(document => document.hydrate)) &&
        clientExecution.length === 0
      ) {
        throw new Error(
          'surfaces.staticDocuments.clientExecution must include a browser module for hydration or browser federation.',
        );
      }
      // Unlike the framework's inventory of the deployment, only bound files
      // may prove the declared browser flags and execution references here.
      return readBrowserExecution({
        root,
        layout,
        documents,
        staticOnly: true,
        files: artifacts.map(file => file.logicalPath),
      });
    })
    .then(browser => {
      const execution = new Set(clientExecution);
      if (
        producer !== browser.producer ||
        consumer !== browser.consumer ||
        execution.size !== browser.clientExecutionPaths.length ||
        browser.clientExecutionPaths.some(file => !execution.has(file)) ||
        browser.clientAssetPaths.some(file => !ui.has(file))
      ) {
        throw new Error(
          'surfaces.staticDocuments must match the bound UI/client modules, assets and browser federation flags.',
        );
      }
    });
}
