/** @param {Request} request */
export function requestHandler(request) {
  const renderError = request.headers.get('x-render-error');
  if (renderError !== null && renderError !== '') {
    throw new Error('custom render error');
  }
  return new Response('SSR Render', {
    headers: {
      'content-type': 'text/html; charset=UTF-8',
    },
  });
}
