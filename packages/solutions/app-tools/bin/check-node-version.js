// Both executables must check the published engine before loading dependencies.
const { engines } = require('../package.json');
const minimum = engines.node.slice(2).split('.').map(Number);
const current = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.versions.node);
if (
  current === null ||
  minimum.reduce(
    (order, part, index) =>
      order !== 0 ? order : Number(current[index + 1]) - part,
    0,
  ) < 0
) {
  console.error(
    `UltraModern.js requires Node.js ${engines.node}; detected v${process.versions.node}. Legacy Node runtimes and transpiler fallbacks are unsupported.`,
  );
  process.exit(1);
}
