import type { LoaderFunctionArgs } from '@modern-js/runtime/router';
import { wait } from '@modern-js/utils/universal';
import type { User } from './page';

export default async ({ params }: LoaderFunctionArgs) => {
  const userId = params['id'];

  await wait(200);
  const user: User = {
    name: `user${userId}`,
    age: 18,
  };

  return Response.json(user);
};
