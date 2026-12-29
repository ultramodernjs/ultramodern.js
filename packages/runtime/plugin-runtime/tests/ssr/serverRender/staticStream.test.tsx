import { initHooks } from '@modern-js/plugin/runtime';
import { storage } from '@modern-js/runtime-utils/node';
import {
  type RenderToPipeableStreamOptions,
  renderToPipeableStream,
} from 'react-dom/server';
import { ESCAPED_SHELL_STREAM_END_MARK } from '../../../src/common';
import {
  getInitialContext,
  setGlobalContext,
  setGlobalInternalRuntimeContext,
} from '../../../src/core/context';
import { createReadableStreamFromElement } from '../../../src/core/server/stream/createReadableStream';

rs.mock('react-dom/server', () => ({ renderToPipeableStream: rs.fn() }));

// React normally reports several callbacks together. Drive each one alone,
// including after the outer Response has already received a partial shell.
test.each([
  'throw',
  'onShellError',
  'onError',
  'onBrowserBailout',
  'late error',
  'late shell error',
])('static stream rejects on %s and terminates exactly once', stage => {
  setGlobalContext({ enableRsc: false });
  const hooks = initHooks<{}, ReturnType<typeof getInitialContext>>();
  setGlobalInternalRuntimeContext({ hooks });
  const terminal = rs.fn();
  const onError = rs.fn();
  const abort = rs.fn();
  hooks.extendStreamSSR.tap(() => ({ onTerminal: terminal }));
  const error = new Error(`React ${stage}`);
  let callbacks!: RenderToPipeableStreamOptions;
  rs.mocked(renderToPipeableStream).mockImplementationOnce((_, options) => {
    if (stage === 'throw') throw error;
    callbacks = options!;
    queueMicrotask(() => {
      switch (stage) {
        case 'onShellError':
          callbacks.onShellError!(error);
          break;
        case 'onError':
          callbacks.onError!(error, {});
          break;
        case 'onBrowserBailout':
          callbacks.onBrowserBailout!(error, {});
          break;
        default:
          callbacks.onAllReady!();
      }
    });
    return {
      abort,
      pipe(destination) {
        destination.write(`<p>partial</p>${ESCAPED_SHELL_STREAM_END_MARK}`);
        return destination;
      },
    };
  });
  const runtimeContext = getInitialContext(false);
  runtimeContext.ssrContext = runtimeContext.requestContext;
  const rendering = storage.run({}, () =>
    createReadableStreamFromElement(new Request('http://localhost/'), <div />, {
      staticGenerate: true,
      runtimeContext,
      config: {},
      ssrConfig: true,
      htmlTemplate: '<html><body><!--<?- html ?>--></body></html>',
      entryName: 'main',
      onError,
    }),
  );
  const rejected =
    stage === 'late error' || stage === 'late shell error'
      ? rendering.then(stream => {
          const reader = stream.getReader();
          return reader.read().then(({ value }) => {
            expect(new TextDecoder().decode(value)).toContain('partial');
            if (stage === 'late error') callbacks.onError!(error, {});
            else callbacks.onShellError!(error);
            return expect(reader.read()).rejects.toBe(error);
          });
        })
      : expect(rendering).rejects.toBe(error);
  return rejected.then(() => {
    expect(terminal).toHaveBeenCalledExactlyOnceWith({
      status: 'error',
      error,
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    if (stage !== 'throw') expect(abort).toHaveBeenCalledTimes(1);
  });
});
