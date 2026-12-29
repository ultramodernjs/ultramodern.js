import { getUser } from '@service/user';

export const get = () => (getUser().name === 'modern.js' ? 'hello' : '');
