import { wait } from '@modern-js/utils/universal';

export default async () => {
  await wait(200);
  throw new Error('error occurs');
};
