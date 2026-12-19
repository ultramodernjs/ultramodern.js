# Modern.js Contributing Guide

- [English Version](./packages/document/docs/en/community/contributing-guide.mdx)
- [中文版](./packages/document/docs/zh/community/contributing-guide.mdx)

## UltraModern root workspace

The root workspace uses Node.js 26.13.1 and [pnpm 12.30.1](https://github.com/pnpm/pnpm/releases/tag/v12.30.1).
From the repository root, run `mise install` to provision the versions in
[`.mise.toml`](./.mise.toml), then `mise exec -- pnpm install --frozen-lockfile`.
Repeat installs reuse pnpm's workspace state and cached lockfile verification.
If a script reports stale dependencies, finish the install before retrying.
Build and test commands won't relink the workspace for you.

- For a clean reinstall, run `pnpm ci` (also available as `pnpm run setup`).
  It clears workspace `node_modules` before installing from the frozen lockfile.
  `pnpm run reset` runs just the cleanup.
- After intentional dependency edits, run `pnpm install` and review the lockfile
  diff. Keep both YAML documents, which pin pnpm itself and the workspace graph.
- Review dependency scripts with `pnpm permissions list --capability=build`
  and record build decisions in `allowBuilds` in [pnpm-workspace.yaml](./pnpm-workspace.yaml).
  The repo manages its agent skill directories through `pnpm run sync:skills`.

New releases are eligible immediately. For the first 24 hours, pnpm checks
for a downgrade in publisher trust evidence, including during frozen installs.
Keep any reviewed exception specific to an exact version and remove it when
that version leaves the lockfile.
