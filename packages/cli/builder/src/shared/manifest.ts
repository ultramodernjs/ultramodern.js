import type { ManifestPluginOptions } from 'rspack-manifest-plugin';

export const generateManifest: NonNullable<
  ManifestPluginOptions['generate']
> = (seed, files, entries) => {
  const manifestFiles = files.reduce((manifest, file) => {
    manifest[file.name] = file.path;
    return manifest;
  }, seed);

  const entrypointFiles = Object.values(entries).reduce<string[]>(
    (previous, filenames) =>
      previous.concat(filenames.filter(fileName => !fileName.endsWith('.map'))),
    [],
  );

  return {
    files: manifestFiles,
    entrypoints: entrypointFiles,
  };
};
