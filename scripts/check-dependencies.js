const {
  assertRendererRouterCore,
} = require('./check-renderer-router-core.cjs');

async function main() {
  const { CDVC } = await import('check-dependency-version-consistency');
  const workspace = new CDVC('.', { ignorePackagePattern: ['^@examples/'] });
  // Native snapshots and localized masks require the accepted Core archive.
  // This is an artifact provenance boundary, not a version preference.
  assertRendererRouterCore(workspace.getDependency('@tanstack/router-core'));
  console.log('Renderer Router Core provenance is consistent.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
