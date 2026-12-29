import type { JSX } from '@solidjs/web';
import { createSignal, flush } from 'solid-js';
import { mountApplication } from '../../src/client';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Link,
  RouterContextProvider,
} from '../../src/router-binding/index';

async function renderLink(
  view: () => JSX.Element,
  options: {
    rewrite?: NonNullable<Parameters<typeof createRouter>[0]['rewrite']>;
  } = {},
) {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ['/'] }),
    isServer: false,
    ...options,
  });
  await router.load();
  const navigate = rstest
    .spyOn(router, 'navigate')
    .mockResolvedValue(undefined);
  const root = document.createElement('div');
  document.body.appendChild(root);
  const dispose = mountApplication(
    () => <RouterContextProvider router={router}>{view}</RouterContextProvider>,
    root,
  );
  flush();
  return {
    navigate,
    anchor: () => root.querySelector('a') as HTMLAnchorElement,
    cleanup: () => {
      dispose();
      root.remove();
      flush();
      navigate.mockRestore();
    },
  };
}

function click(anchor: HTMLAnchorElement) {
  const event = new MouseEvent('click', {
    bubbles: true,
    cancelable: true,
    button: 0,
  });
  anchor.dispatchEvent(event);
  return event;
}

describe('native Link href safety', () => {
  beforeEach(() => {
    rstest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rstest.restoreAllMocks();
  });

  test.each([
    'javascript:alert(1)',
    ' JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
  ])('a dangerous `to` (%s) renders no href and never navigates', async to => {
    const view = await renderLink(() => (
      <Link to={to} target="_blank">
        Blocked
      </Link>
    ));
    try {
      const anchor = view.anchor();
      expect(anchor.hasAttribute('href')).toBe(false);
      expect(anchor.getAttribute('aria-disabled')).toBe('true');
      expect(anchor.getAttribute('role')).toBe('link');
      click(anchor);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  test('a rewrite to a dangerous external URL renders no href', async () => {
    const view = await renderLink(
      () => (
        <Link to="/" target="_blank">
          Rewritten
        </Link>
      ),
      {
        rewrite: {
          output: () => new URL('javascript:alert(1)'),
        },
      },
    );
    try {
      const anchor = view.anchor();
      expect(anchor.hasAttribute('href')).toBe(false);
      expect(anchor.getAttribute('aria-disabled')).toBe('true');
      click(anchor);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  test('a disabled external URL renders without an href', async () => {
    const view = await renderLink(() => (
      <Link to={'https://example.com/docs'} disabled>
        External
      </Link>
    ));
    try {
      const anchor = view.anchor();
      expect(anchor.hasAttribute('href')).toBe(false);
      expect(anchor.getAttribute('aria-disabled')).toBe('true');
      click(anchor);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  test('an allowed external URL renders as a plain anchor', async () => {
    const view = await renderLink(() => (
      <Link to={'https://example.com/docs'}>External</Link>
    ));
    try {
      const anchor = view.anchor();
      expect(anchor.getAttribute('href')).toBe('https://example.com/docs');
      expect(anchor.hasAttribute('aria-disabled')).toBe(false);
      const event = click(anchor);
      expect(event.defaultPrevented).toBe(false);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });
});

describe('native Link reactive target', () => {
  test('a reactive `to` moves from external to internal', async () => {
    const [to, setTo] = createSignal<string>('https://example.com/docs');
    const view = await renderLink(() => <Link to={to()}>Target</Link>);
    try {
      expect(view.anchor().getAttribute('href')).toBe(
        'https://example.com/docs',
      );

      setTo('/about');
      flush();
      const anchor = view.anchor();
      expect(anchor.getAttribute('href')).toBe('/about');
      const event = click(anchor);
      expect(event.defaultPrevented).toBe(true);
      expect(view.navigate).toHaveBeenCalledTimes(1);
      expect(view.navigate.mock.calls[0]?.[0]).toMatchObject({ to: '/about' });
    } finally {
      view.cleanup();
    }
  });

  test('a reactive `to` moves from internal to external', async () => {
    const [to, setTo] = createSignal<string>('/about');
    const view = await renderLink(() => <Link to={to()}>Target</Link>);
    try {
      expect(view.anchor().getAttribute('href')).toBe('/about');

      setTo('https://example.com/docs');
      flush();
      const anchor = view.anchor();
      expect(anchor.getAttribute('href')).toBe('https://example.com/docs');
      const event = click(anchor);
      expect(event.defaultPrevented).toBe(false);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  test('a reactive `to` moves between two external URLs', async () => {
    const [to, setTo] = createSignal<string>('https://example.com/a');
    const view = await renderLink(() => <Link to={to()}>Target</Link>);
    try {
      setTo('https://example.com/b');
      flush();
      expect(view.anchor().getAttribute('href')).toBe('https://example.com/b');
    } finally {
      view.cleanup();
    }
  });

  test('a reactive `to` that becomes dangerous drops its href', async () => {
    const warn = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    const [to, setTo] = createSignal<string>('/about');
    const view = await renderLink(() => <Link to={to()}>Target</Link>);
    try {
      setTo('javascript:alert(1)');
      flush();
      const anchor = view.anchor();
      expect(anchor.hasAttribute('href')).toBe(false);
      click(anchor);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
      warn.mockRestore();
    }
  });

  test('state props keep reactive values for keys returned from the start', async () => {
    const warn = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    const [ready, setReady] = createSignal<string | undefined>(undefined);
    const [extra, setExtra] = createSignal(false);
    const view = await renderLink(() => (
      <Link
        to="/next"
        inactiveProps={() => ({
          'data-ready': ready(),
          ...(extra() ? { 'data-late': 'yes' } : {}),
        })}
      >
        Next
      </Link>
    ));
    try {
      expect(view.anchor().hasAttribute('data-ready')).toBe(false);
      setReady('yes');
      flush();
      expect(view.anchor().getAttribute('data-ready')).toBe('yes');
      expect(warn).not.toHaveBeenCalled();
      // A key first returned later cannot be applied, and is reported.
      setExtra(true);
      flush();
      expect(view.anchor().hasAttribute('data-late')).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"data-late"'));
    } finally {
      view.cleanup();
      warn.mockRestore();
    }
  });

  test('a target from state props reaches the anchor and its click', async () => {
    const inactiveProps: JSX.AnchorHTMLAttributes<HTMLAnchorElement> = {
      target: '_blank',
    };
    const view = await renderLink(() => (
      <Link to="/next" inactiveProps={inactiveProps}>
        Next
      </Link>
    ));
    try {
      const anchor = view.anchor();
      expect(anchor.getAttribute('target')).toBe('_blank');
      const event = click(anchor);
      expect(event.defaultPrevented).toBe(false);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  test('state props supply role and ARIA state the Link does not own', async () => {
    const view = await renderLink(() => (
      <>
        <Link
          to="/"
          activeOptions={{ exact: true }}
          activeProps={{ role: 'menuitem' }}
        >
          Home
        </Link>
        <Link
          to="/next"
          inactiveProps={{ role: 'menuitem', 'aria-current': 'step' }}
        >
          Next
        </Link>
      </>
    ));
    try {
      const [active, inactive] = Array.from(document.querySelectorAll('a'));
      if (active === undefined || inactive === undefined)
        throw new Error('Expected both links');
      expect(active.getAttribute('role')).toBe('menuitem');
      // The Link owns aria-current while active.
      expect(active.getAttribute('aria-current')).toBe('page');
      expect(inactive.getAttribute('role')).toBe('menuitem');
      expect(inactive.getAttribute('aria-current')).toBe('step');
    } finally {
      view.cleanup();
    }
  });

  test('a download link leaves the click to the browser', async () => {
    const view = await renderLink(() => (
      <Link to="/report" download="report.csv">
        Report
      </Link>
    ));
    try {
      const event = click(view.anchor());
      expect(event.defaultPrevented).toBe(false);
      expect(view.navigate).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  test('reloadDocument reaches the router, which performs a full page load', async () => {
    const view = await renderLink(() => (
      <Link to="/fresh" reloadDocument>
        Fresh
      </Link>
    ));
    try {
      click(view.anchor());
      expect(view.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ to: '/fresh', reloadDocument: true }),
      );
    } finally {
      view.cleanup();
    }
  });

  test('state props that name ref or onClick do not replace the Link handlers', async () => {
    const stateClick = rstest.fn();
    const view = await renderLink(() => (
      <Link
        to="/next"
        activeProps={{ onClick: stateClick, ref: () => {} }}
        inactiveProps={{ onClick: stateClick }}
      >
        Next
      </Link>
    ));
    try {
      click(view.anchor());
      expect(view.navigate).toHaveBeenCalledTimes(1);
    } finally {
      view.cleanup();
    }
  });

  test('an onClick from state props runs and can prevent navigation', async () => {
    const stateClick = rstest.fn();
    const view = await renderLink(() => (
      <Link to="/next" inactiveProps={{ onClick: stateClick }}>
        Next
      </Link>
    ));
    try {
      click(view.anchor());
      expect(stateClick).toHaveBeenCalledTimes(1);
      expect(view.navigate).toHaveBeenCalledTimes(1);
    } finally {
      view.cleanup();
    }
    const preventing = await renderLink(() => (
      <Link
        to="/next"
        inactiveProps={{
          onClick: (event: MouseEvent) => event.preventDefault(),
        }}
      >
        Next
      </Link>
    ));
    try {
      click(preventing.anchor());
      expect(preventing.navigate).not.toHaveBeenCalled();
    } finally {
      preventing.cleanup();
    }
  });

  test('intent handlers from state props run with and without intent preload', async () => {
    for (const preload of ['intent', false] as const) {
      const onFocus = rstest.fn();
      const onMouseEnter = rstest.fn();
      const view = await renderLink(() => (
        <Link
          to="/next"
          preload={preload}
          inactiveProps={{ onFocus, onMouseEnter }}
        >
          Next
        </Link>
      ));
      try {
        const anchor = view.anchor();
        anchor.dispatchEvent(new FocusEvent('focus'));
        anchor.dispatchEvent(new MouseEvent('mouseenter'));
        expect(onFocus).toHaveBeenCalledTimes(1);
        expect(onMouseEnter).toHaveBeenCalledTimes(1);
      } finally {
        view.cleanup();
      }
    }
  });
});
