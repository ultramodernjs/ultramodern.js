/** @jsxImportSource @solidjs/web */
import { hydrate, render } from '@solidjs/web';
import { App, createAppRouter } from './App';

const probe: typeof globalThis & {
  __solidRouter?: ReturnType<typeof createAppRouter>;
  __initialButton?: HTMLButtonElement | null;
  __solidDispose?: () => void;
  __hydratedSameNode?: boolean;
} = globalThis;

const router = createAppRouter();
probe.__solidRouter = router;
const root = document.getElementById('root');
if (root === null) throw new Error('Missing Solid admission root');
probe.__initialButton = root.querySelector('button');
const app = () => <App router={router} />;
const options = { renderId: 'admission' };
probe.__solidDispose = root.hasChildNodes()
  ? hydrate(app, root, options)
  : render(app, root, undefined, options);
probe.__hydratedSameNode =
  probe.__initialButton === root.querySelector('button');
