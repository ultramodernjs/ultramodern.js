import type { UserConfig } from '../../types';
import type { RequestHandlerConfig } from '../../types/requestHandler';

export function createRequestHandlerConfig(
  userConfig: UserConfig,
): RequestHandlerConfig {
  const { output, server, security, html, source } = userConfig;

  const nonce = security?.nonce;
  const inlineScripts = output?.inlineScripts;
  const inlineStyles = output?.inlineStyles;
  const crossorigin = html?.crossorigin;
  const scriptLoading = html?.scriptLoading;

  return {
    ssr: server?.ssr,
    ssrByEntries: server?.ssrByEntries,
    ...(nonce === undefined ? {} : { nonce }),
    ...(inlineScripts === undefined ? {} : { inlineScripts }),
    ...(inlineStyles === undefined ? {} : { inlineStyles }),
    ...(crossorigin === undefined ? {} : { crossorigin }),
    ...(scriptLoading === undefined ? {} : { scriptLoading }),
    useJsonScript: server?.useJsonScript,
    enableAsyncEntry: source?.enableAsyncEntry,
  };
}
