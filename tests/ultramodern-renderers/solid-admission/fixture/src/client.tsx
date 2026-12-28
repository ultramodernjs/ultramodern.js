/** @jsxImportSource @solidjs/web */
import { hydrate, render } from '@solidjs/web';
import { App, createAppRouter } from './App';

declare global {
  var __solidRouter: ReturnType<typeof createAppRouter>;
  var __initialButton: HTMLButtonElement | null;
  var __solidDispose: ReturnType<typeof hydrate>;
  var __hydratedSameNode: boolean;
}

const router = createAppRouter();
globalThis.__solidRouter = router;
const root = document.getElementById('root');
if (root === null) throw new Error('Missing admission root');
globalThis.__initialButton = root.querySelector('button');
const view = () => <App router={router} />;
const options = { renderId: 'admission' };
globalThis.__solidDispose = root.hasChildNodes()
  ? hydrate(view, root, options)
  : render(view, root, undefined, options);
globalThis.__hydratedSameNode =
  globalThis.__initialButton === root.querySelector('button');
