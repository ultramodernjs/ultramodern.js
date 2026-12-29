/** @typedef {'default' | 'mixed' | 'none'} Hydration */
/** @typedef {(typeof pages)[number]} Page */
export const siteOrigin = 'https://website.example';
export const pages = /** @type {const} */ ([
  {
    path: '/',
    lang: 'cs',
    heading: 'Pražský zápisník',
    title: 'Domů | Pražský zápisník',
    description: 'Příběhy z pražských ulic a zahrad.',
  },
  {
    path: '/en/',
    lang: 'en',
    heading: 'Prague notebook',
    title: 'Home | Prague notebook',
    description: 'Stories from the streets and gardens of Prague.',
  },
  {
    path: '/blog/hello/',
    lang: 'cs',
    heading: 'Ahoj z Vltavy',
    title: 'První zápis | Pražský zápisník',
    description: 'Ranní procházka podél Vltavy.',
  },
  {
    path: '/en/blog/hello/',
    lang: 'en',
    heading: 'Hello from the Vltava',
    title: 'First post | Prague notebook',
    description: 'A morning walk along the Vltava.',
  },
]);

/** @param {Page} page */
export function alternates(page) {
  const cs = page.lang === 'en' ? page.path.slice(3) : page.path;
  return { cs: siteOrigin + cs, en: `${siteOrigin}/en${cs}` };
}

/** @param {Page} page @param {Hydration} hydration */
export function isHydrated(page, hydration) {
  return (
    hydration === 'default' ||
    (hydration === 'mixed' && page.path !== '/en/blog/hello/')
  );
}
