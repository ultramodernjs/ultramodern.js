const {
  resolveOwnedEffectCompiler,
  readOwnedEffectCompilerSource,
} = require('../../packages/solutions/app-tools-extensions/compiler/resolve.cjs');
const source = readOwnedEffectCompilerSource();

function getExePath() {
  const compiler = resolveOwnedEffectCompiler({ from: __filename });
  if (compiler.kind !== 'owned') {
    throw new Error(
      'Repository-owned Effect tsrs payload required for this host. Stage the matching compiler payload before requesting execution.',
    );
  }
  return compiler.executable;
}

module.exports = {
  getExePath,
  distribution: source.distribution,
  effectVersion: source.effect.baseVersion,
  tsrsVersion: source.tsrs.version,
  typescriptCommit: source.typescript.sourceCommit,
  typescriptVersion: source.typescript.version,
};
