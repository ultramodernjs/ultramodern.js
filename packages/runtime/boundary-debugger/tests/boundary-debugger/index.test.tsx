import { ultramodernBoundaryDebuggerPlugin as exportedPlugin } from '@modern-js/boundary-debugger';
import { initHooks, runtime } from '@modern-js/plugin/runtime';
import ReactDomServer from 'react-dom/server';
import ultramodernBoundaryDebuggerPlugin from '../../src/boundary-debugger';

describe('ultramodern boundary debugger', () => {
  it('exports the same plugin through the fork-owned package subpath without browser globals', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
    expect(exportedPlugin).toBe(ultramodernBoundaryDebuggerPlugin);
  });

  it('registers through the native runtime and preserves the application during SSR', () => {
    const { runtimeContext } = runtime.run({
      config: {},
      plugins: [
        exportedPlugin({
          enabledByDefault: true,
          metadata: { appId: 'shell', boundaries: [], schemaVersion: 1 },
        }),
      ],
    });
    expect(runtimeContext.hooks.wrapRoot.hasTaps()).toBe(true);
    const OriginalApp = () => <main>native app</main>;
    const App = runtimeContext.hooks.wrapRoot.call(OriginalApp);
    expect(App).not.toBe(OriginalApp);
    expect(ReactDomServer.renderToString(<App />)).toBe(
      '<main>native app</main>',
    );
  });

  it('does not render debug controls during SSR', () => {
    const plugin = ultramodernBoundaryDebuggerPlugin({
      controlMode: 'visible',
      enabledByDefault: true,
      legacySelector: '[data-mf-remote]',
      metadata: {
        appId: 'shell',
        boundaries: [
          {
            appId: 'catalog',
            mfName: 'catalog',
          },
        ],
        schemaVersion: 1,
      },
    });

    const hooks = initHooks();
    plugin.setup({ wrapRoot: hooks.wrapRoot.tap });
    const App = hooks.wrapRoot.call(() => <main>app</main>);
    expect(ReactDomServer.renderToString(<App />)).toBe('<main>app</main>');
  });
});
