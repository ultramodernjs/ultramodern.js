# Agent Working Rules

1. Default publish/push remote is the user's fork: `bleedingdev`.
2. Do not push or publish to upstream `origin` (`web-infra-dev/modern.js`) unless the user explicitly requests it.
3. Hacks that hide framework defects in an app or demo are forbidden. Do not add app-level shims, custom navigation wrappers, manual click interception, synthetic `<a>` handlers, local config suppressions, generated-file edits, hook bypasses, or one-off patches to make a broken framework behavior look fixed. Use native framework/router primitives directly in apps, and fix broken behavior in the owning framework/runtime/tooling layer. "Owning layer" is not a licence to edit upstream files: when the owning layer is fork-owned, fix it there directly; when it is upstream-owned, Rule 5 decides how the fix lands.
4. If `/Users/satan/side/experiments/tractor-store-vertical` exists when UltraModern.js generator/runtime/tooling changes, update and validate that demo as downstream release acceptance before closing the work. Preserve its visible Tractor UI unless the user explicitly requests a design change.
5. Fork boundary — every change under `packages/**` is in exactly one of two buckets.
   - **Bucket A — additive fork behavior** (new features, subsystems, plugins, gates, instrumentation) MUST live in fork-owned packages. The reference shape is `@modern-js/server-runtime-extensions` (`packages/server/runtime-extensions`), which hosts the fork's Module Federation server logic behind the existing `ServerPlugin` extension point. Never write a new fork subsystem into a vanilla upstream package, and never grow an existing one there.
   - **Bucket B — changes to upstream-owned lines** (any file that exists at the audited base recorded in `FORK-DIVERGENCE.md`, including its identity across renames) is allowed only as one of: (1) a PR to upstream `origin`, (2) use of an existing upstream extension point, or (3) a reviewed inline patch. There is no fixed per-file PR line limit; choose the implementation by ownership, correctness, and maintainability.
   - Every accepted **non-shrink** Bucket-B change requires a same-PR `FORK-DIVERGENCE.md` entry — owner, reason, and a disposition drawn from that file's "Disposition vocabulary" table. A componentwise genuine shrink (neither cumulative metric grows and at least one falls) needs no ledger ceremony. Equal-count replacement and rename are non-shrinks.
   - The enforcing gate is `node scripts/ultramodern-boundary-check/check-fork-import-boundary.js`. Verification measures the complete canonical scope recorded in `scripts/ultramodern-boundary-check/divergence-allowlist.json` against its fixed audited base (`eded841256`, upstream's `Release v3.8.2 (#8810)` mainline commit); caller-selected roots, pathspecs, alternate allowlists, malformed budgets/totals, or unresolved refs fail closed. Plain `--write-divergence-allowlist` only locks in shrink. A raised/new budget additionally requires the explicit `--record-growth --merge-base <PR-base> --head <commit>` writer operation and a same-PR ledger change; CI independently verifies the committed measurement and ledger evidence. Base/scope transitions require `--rebase-divergence-allowlist` with the same reviewed ref and ledger evidence. `allowlist.json` is separate and used only by `--mode imports`; do not confuse the two. The `v3.8.2` tag (`e642cd16`) is patch-equivalent to the audited base commit but not an ancestor of `HEAD`; measure against the mainline commit, never the tag.

# AGENTS.md - Modern.js monorepo

## Repository Shape

- Modern.js is a React-based progressive web framework; the upstream mainline is v3.
- This is a pnpm + nx monorepo. Major package areas:
  - `packages/solutions/app-tools` - app engineering solution, high-risk.
  - `packages/cli/*` - builder and CLI plugins, high-risk.
  - `packages/runtime/*` - runtime, high-risk.
  - `packages/server/*` - server and BFF, high-risk.
  - `packages/toolkit/*` - utilities, including `create`.
  - `packages/document` - Rspress documentation site, emits llms.txt.

## Common Commands

- Install dependencies: `pnpm install` (installs git hooks only; it does not build)
- Build all framework packages: `pnpm prepare-build:local`
- Build one package: `pnpm --filter <pkg> build`
- Unit tests: `pnpm test:ut` from repo root, or `pnpm --filter <pkg> test` for a package.
- Framework integration tests: `pnpm test:framework`
- Builder e2e tests: `pnpm test:builder`
- Skill regressions: `node tests/skill/feature-enable.mjs`
- For integration E2E changes, use `pnpm preflight:behavior --list --format md` to find the affected user-visible contracts. Run `pnpm preflight:behavior --behavior <id>` and `pnpm verify:behavior --behavior <id>` for affected bindings. Do not weaken an existing behavior contract to make a test pass.
- Dependency checks: `pnpm check-dependencies`, `pnpm check-source-dependencies` (`--staged` for the Git index), and `pnpm lint:package-json`. After building, run `pnpm check-package-exports`.
- Style: Biome via `biome.json`; run lint before submit.
- Published changes need a changeset: `pnpm change`

## Boundaries

- Do not hand-edit `pnpm-lock.yaml`, `dist/`, `node_modules/`, or package `CHANGELOG.md` unless the task explicitly requires it.
- Do not change framework runtime semantics without tests.
- Do not commit secrets or tokens.
- Prefer Modern.js docs lookup through `https://modernjs.dev/llms.txt`; use `https://modernjs.dev/llms-full.txt` only for larger targeted excerpts.
- Match answers and changes to the repository's current version, not unreleased future docs.

## Skills Routing

- Always use the `$show-me` skill when creating or rewriting a pull request description. Lead with the concrete behavior and include the smallest useful diagram, code-shape sketch, or diff next to a brief explanation; describe the final scope and relevant validation.
- UltraModern.js has no external adoption compatibility requirement yet. Remove obsolete APIs, aliases, compatibility layers, and framework upgrade/migration machinery directly. Document the current supported contract rather than migration paths. This does not remove application database schema migrations or platform interoperability required by current features.
- User-facing Modern.js application skills live under root `skills/<name>/`.
- Maintainer-facing repository skills live under `scripts/skills/<name>/`.
- `.claude/skills`, `.agents/skills`, and `.cursor/skills` are generated mirrors from `pnpm sync:skills` and should not be hand-edited.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:ca08a54f -->
## Beads Issue Tracker

**Note:** `br` is non-invasive and never executes git commands. After `br sync --flush-only`, you must manually run `git add .beads/ && git commit`.

This project uses **br (beads_rust)** for issue tracking.

### Quick Reference

```bash
br ready                # Find available work
br show <id>            # View issue details
br update <id> --claim  # Claim work
br close <id>           # Complete work
```

### Rules

- Use `br` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists

## Session Completion

**When ending a work session**, you MUST complete ALL steps below. Work is NOT complete until `git push` succeeds.

**MANDATORY WORKFLOW:**

1. **File issues for remaining work** - Create issues for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **PUSH TO REMOTE** - This is MANDATORY:
   ```bash
   git pull --rebase
   br sync --flush-only
   git add .beads/
   git commit -m "sync beads"
   git push
   git status  # MUST show "up to date with origin"
   ```
5. **Clean up** - Clear stashes, prune remote branches
6. **Verify** - All changes committed AND pushed
7. **Hand off** - Provide context for next session

**CRITICAL RULES:**
- Work is NOT complete until `git push` succeeds
- NEVER stop before pushing - that leaves work stranded locally
- NEVER say "ready to push when you are" - YOU must push
- If push fails, resolve and retry until it succeeds
<!-- END BEADS INTEGRATION -->
