// These numbers cross the HTML boundary, including between independently built
// server and client modules. Their type is the wire value, not an enum identity.
export const RenderLevel = Object.freeze({
  CLIENT_RENDER: 0,
  SERVER_RENDER: 2,
});
export type RenderLevel = (typeof RenderLevel)[keyof typeof RenderLevel];

export const SSR_DATA_JSON_ID = '__MODERN_SSR_DATA__';

export const ROUTER_DATA_JSON_ID = '__MODERN_ROUTER_DATA__';
