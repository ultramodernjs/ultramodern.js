import { resolveCloudflareMode } from '../../src/cloudflare/mode';

it('distinguishes request SSR from explicit assets-only dispatch', () => {
  expect(resolveCloudflareMode()).toBe('worker');
  expect(resolveCloudflareMode({ ssr: false })).toBe('worker');
  expect(resolveCloudflareMode({ mode: 'worker', ssr: false })).toBe('worker');
  expect(resolveCloudflareMode({ mode: 'assets-only' })).toBe('assets-only');
  expect(() =>
    resolveCloudflareMode({ mode: 'assets-only', ssr: true }),
  ).toThrow('deploy.worker.ssr');
  expect(() => resolveCloudflareMode(JSON.parse('{"mode":"assets"}'))).toThrow(
    'deploy.worker.mode',
  );
});
