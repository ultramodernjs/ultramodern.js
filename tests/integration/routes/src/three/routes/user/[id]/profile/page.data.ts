import type { ActionFunction, LoaderFunction } from '@modern-js/runtime/router';
import { modernTestActionName } from '../../../../../common/utils';

const storage = new Map<string, string>();
const keyFor = (id: string | undefined) => `${modernTestActionName}:${id}`;

export const loader: LoaderFunction = ({ params }) =>
  storage.get(keyFor(params['id'])) ?? null;

export const action: ActionFunction = async ({ request, params }) => {
  const body: unknown = await request.json();
  if (
    typeof body !== 'object' ||
    body === null ||
    !('name' in body) ||
    typeof body.name !== 'string'
  ) {
    throw new TypeError('Expected a profile name');
  }
  const { name } = body;
  storage.set(keyFor(params['id']), name.trim().toUpperCase());
  return true;
};
