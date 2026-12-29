import { toLowerCase, toUpperCase } from '@common/index';

export const strAdd = (str1: string, str2: string) =>
  `${toUpperCase(str1)}${toLowerCase(str2)}`;
