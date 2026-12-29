import { defineConfig } from '@modern-js/app-tools';
import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const titles: Record<string, string> = {
  'development/dev': 'Handbook preview',
  'production/build': 'Published handbook',
};

export default defineConfig(({ env, command }) => {
  const title = titles[`${env}/${command}`];
  return applyBaseConfig({ html: title === undefined ? {} : { title } });
});
