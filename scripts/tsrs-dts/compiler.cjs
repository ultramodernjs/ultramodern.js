const {
  resolveOfficialTsrs,
} = require('../../packages/solutions/app-tools-extensions/src/build-config/internal-effect-discovery.ts');
const compiler = resolveOfficialTsrs(__filename);
module.exports = { ...compiler, getExePath: () => compiler.executable };
