export const loadEsmOnly = async () => {
  const [esmOnly, esmTla, local] = await Promise.all([
    // `exports` only has an `import` condition.
    import('dev-server-esm-only'),
    // Top-level await.
    import('dev-server-esm-tla'),
    // Native TypeScript resolution must also handle extensionless aliases.
    import('@shared/serverReload'),
  ]);
  return [esmOnly.value, esmTla.value, local.Version.Current].join(',');
};
