import { getUser } from '@service/user';

export const get = async () => (getUser().name === 'modern.js' ? 'hello' : '');
