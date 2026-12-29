import { App } from '@modelcontextprotocol/ext-apps';
import { expect, it, rstest } from '@rstest/core';
import {
  getEntryMcpState,
  subscribeEntryMcpState,
  updateEntryMcpState,
} from '../src/ui/entry-state';
import { reduceViewState, resultProps } from '../src/ui/state';

it('clears stale errors and connections without losing results on reconnect', () => {
  rstest.stubGlobal('window', {});
  try {
    const app = new App({ name: 'test', version: '1' });
    const listener = rstest.fn();
    const unsubscribe = subscribeEntryMcpState(listener);
    updateEntryMcpState({ status: 'error', error: 'failed', resultCount: 1 });
    updateEntryMcpState({ status: 'connecting', app, error: undefined });
    expect(getEntryMcpState().error).toBeUndefined();
    expect(getEntryMcpState().app).toBe(app);
    unsubscribe();
    updateEntryMcpState({ status: 'closed', app: undefined });
    expect(getEntryMcpState().app).toBeUndefined();
    expect(getEntryMcpState().resultCount).toBe(1);
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    rstest.unstubAllGlobals();
  }
});

it('uses structured output and never leaks previous results into a new call', () => {
  const state = reduceViewState(
    { cancelled: false },
    {
      type: 'result',
      result: { content: [], structuredContent: { todos: ['a'] } },
    },
  );
  expect(resultProps(state.result)).toEqual({ todos: ['a'] });
  expect(reduceViewState(state, { type: 'input' })).toEqual({
    cancelled: false,
  });
  expect(reduceViewState(state, { type: 'cancelled' })).toEqual({
    cancelled: true,
  });
  expect(reduceViewState(state, { type: 'teardown' })).toEqual({
    cancelled: false,
  });
  expect(
    resultProps({
      content: [],
      structuredContent: { secret: true },
      isError: true,
    }),
  ).toEqual({});
});
