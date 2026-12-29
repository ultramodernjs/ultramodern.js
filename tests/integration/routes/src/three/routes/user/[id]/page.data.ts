import type { LoaderFunction } from '@modern-js/runtime/router';

export const loader: LoaderFunction = ({ params }) =>
  Response.json(
    { id: params['id'] },
    { headers: { 'x-fixture-loader': 'user-page' } },
  );
