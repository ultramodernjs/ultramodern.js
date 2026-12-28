/** @jsxImportSource @solidjs/web */
import {
  type AssetManifest,
  generateHydrationScript,
  renderToStream,
} from '@solidjs/web';
import { App, createAppRouter } from './App';
export function renderApp(manifest: AssetManifest, url = '/') {
  const router = createAppRouter(true, url);
  const errors: unknown[] = [];
  return router
    .load()
    .then(() =>
      renderToStream(() => <App router={router} />, {
        renderId: 'admission',
        manifest,
        onError: error => {
          errors.push(error);
        },
      }),
    )
    .then(html => {
      if (errors.length > 0) throw errors[0];
      return html;
    });
}
export function hydrationScript() {
  return generateHydrationScript();
}
export { probeStreaming } from './stream-probe';
