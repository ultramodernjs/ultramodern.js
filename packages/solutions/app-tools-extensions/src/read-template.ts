import path from 'node:path';

export const getTemplatePath = (file: string) =>
  path.join(__dirname, 'templates', file);
