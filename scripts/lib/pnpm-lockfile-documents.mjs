// pnpm 12 stores its package-manager graph before the workspace graph.
// Keep this merger dependency-free for the pre-install release-age audit.
/**
 * @typedef {{
 *   lockfileVersion?: string | number,
 *   importers?: Record<string, Record<string, unknown>>,
 *   packages?: Record<string, unknown>,
 *   snapshots?: Record<string, unknown>
 * }} Lockfile
 */
/**
 * Single YAML values pass through unchanged; arrays merge into one graph.
 * @template T
 * @overload
 * @param {T} value
 * @returns {T extends readonly (infer Document)[] ? (Document & Lockfile) | Lockfile : T}
 */
/**
 * @param {Lockfile | Lockfile[]} value
 * @returns {Lockfile}
 */
export function mergePnpmLockfileDocuments(value) {
  if (!Array.isArray(value)) return value;
  /** @type {Lockfile} */
  const lockfile = {};
  for (const document of value) {
    if (!Boolean(document?.lockfileVersion) || Array.isArray(document)) {
      throw new Error('Expected pnpm lockfile documents');
    }
    if (
      Boolean(lockfile.lockfileVersion) &&
      lockfile.lockfileVersion !== document.lockfileVersion
    ) {
      throw new Error('Conflicting pnpm lockfile versions');
    }
    const importers = { ...lockfile.importers };
    for (const [name, importer] of Object.entries(document.importers ?? {})) {
      importers[name] = { ...importers[name], ...importer };
    }
    const packages = { ...lockfile.packages, ...document.packages };
    const snapshots = { ...lockfile.snapshots, ...document.snapshots };
    Object.assign(lockfile, document, { importers, packages, snapshots });
  }
  return lockfile;
}
