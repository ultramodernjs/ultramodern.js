import type { CallToolResult } from '@modelcontextprotocol/server';
import { isRecord } from '../manifest';
export interface ViewState {
  result?: CallToolResult;
  cancelled: boolean;
}
export type ViewEvent =
  | { type: 'input'; keepResult?: boolean }
  | { type: 'cancelled' | 'teardown' }
  | { type: 'result'; result: CallToolResult };
export function reduceViewState(state: ViewState, event: ViewEvent): ViewState {
  if (event.type === 'result')
    return { result: event.result, cancelled: false };
  if (event.type === 'input' && event.keepResult === true)
    return { ...state, cancelled: false };
  return { cancelled: event.type === 'cancelled' };
}
export function resultProps(result?: CallToolResult): Record<string, unknown> {
  const output =
    result?.isError === true ? undefined : result?.structuredContent;
  return isRecord(output) ? output : {};
}
