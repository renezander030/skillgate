# Changelog

## Unreleased

## 0.19.2 - 2026-12-25

- Reject incomplete or contradictory passing receipts; require every policy gate to have a matching successful result.
- Reject malformed Node dependency manifests and non-string dependency declarations.
- Require explicit npm lock entries for all dependency names, including inherited JavaScript property names.

This release also includes the 0.19.1 improvements:
- Check Claude Code subagent completion with `install claude-code --subagent-stop`.
- Recognize finish-line commands launched through npx, npm exec, bunx and package-manager dlx commands.
- Block malformed hook payloads and missing or non-string shell commands with the host's own response format.

## 0.19.1 - 2026-12-18

- Add opt-in Claude Code subagent completion gates with `install claude-code --subagent-stop`.

- Recognize finish-line commands launched through npx, npm exec, bunx and package-manager dlx commands.

- Reject malformed JSON hook inputs and missing or non-string shell commands with the host's blocking response.

## 0.18.0 - 2026-12-02

### Added
- `contrib/design-audit/`: a recipe that blocks commit and publish while Impeccable's
  deterministic design detector finds anti-patterns in the changed UI files, with a
  before/after demo.
- `skillgate init --preset before-publish` blocks push and publish on a known-vulnerable
  dependency (new `osv-scanner` gate) or a secret in the diff (new `changed: true` on the
  `trivy` gate). Both wrap the scanner and map its exit code to a verdict.

### Security
- `contrib/fhe-metrics`: `golang.org/x/crypto` v0.59.0 and `golang.org/x/sys` v0.50.0 replace
  versions with known advisories; the module's Go floor moves to 1.26.

## 0.17.0 - 2026-11-29

### Added
- `skillgate install antigravity` gates the Antigravity CLI (`agy`): a fail-closed
  `PreToolUse` hook in `.agents/hooks.json`, checked by `doctor antigravity`. `gate` reads
  agy's `toolCall` payload, judges a `run_command` call as a shell command and answers in
  agy's JSON; before, it allowed every `run_command` call as an ungated tool.
- `skillgate install droid` gates Factory Droid: a fail-closed `PreToolUse` hook on the
  `Execute` shell tool, written to `.factory/hooks.json` when the project has one and to
  `.factory/settings.json` otherwise, checked by `doctor droid`. `gate` judges an `Execute`
  call as a shell command; before, it allowed it as an ungated tool.
- `skillgate install qwen-code` gates Qwen Code: a fail-closed `PreToolUse` hook on
  `run_shell_command` (plus `gatedTools`) in `.qwen/settings.json`, checked by
  `doctor qwen-code`. Qwen Code asks once before it runs a project hook.

### Fixed
- Claude Code's PowerShell tool is gated: `install claude-code` matches `Bash|PowerShell`
  (and upgrades a Bash-only hook when re-run), `gate` judges a `PowerShell` call as a shell
  command, and `doctor claude-code` flags a hook that leaves PowerShell out. Before, a
  `git push` through the PowerShell tool never reached the hook.
- Codex hooks fail closed on Windows: `install codex` adds a `commandWindows` to each hook,
  one `cmd.exe /d /s /c "..."` line that Windows PowerShell 5.1 and cmd.exe both run, and
  `doctor codex` flags a hook without it. Before, Codex ran the POSIX `... || exit 2` line
  under PowerShell, where Windows PowerShell 5.1 cannot parse `||`, so the hook failed
  without blocking.
- A finish-line command inside a shell control structure is gated: `if ...; then git push; fi`,
  `for`/`while`/`until` loops, `! git push`, `case` arms, `{ git push; }` groups, function bodies,
  and PowerShell script blocks (`if (...) { git push }`, `& { git push }`, `Invoke-Command { ... }`).
  Before, the leading keyword or brace hid the command and `gate` allowed it.
- Text a shell reads on stdin is matched: `echo git push | sh`, `printf '...' | bash -s` and a
  here-string (`bash <<< 'git push'`). Text that no shell reads (`echo git push | grep push`,
  `cat <<< ...`) is still data.
- PowerShell's own ways to run a command are matched: `Invoke-Expression`/`iex` (with the
  script as an argument or piped in), `powershell -EncodedCommand` (the script is decoded
  and judged) and `Start-Process` (`start`, `saps`) with `-FilePath`/`-ArgumentList` or
  operands.
- A backslash a POSIX shell drops no longer hides a finish line: `git pu\sh`, `g\it push` and
  `n\pm publish` are read as the commands they run. Windows paths such as
  `C:\tools\git.exe push` still match as before.

## 0.16.1 - 2026-11-23

### Added
- `skillgate install devin` gates Devin Desktop (formerly Windsurf) and the Devin CLI:
  a fail-closed `PreToolUse` hook on the `exec` shell tool in `.devin/hooks.v1.json`,
  checked by `doctor devin`. `gate` now judges an `exec` tool call as a shell command;
  before, it allowed it as an ungated tool.
- `skillgate install <target> --follow-symlinks` writes through a symlinked agent
  configuration (a dotfiles `.claude/settings.json`, say) to the regular file it names
  and keeps the link. Without the flag a link is still refused, now with a hint; a
  dangling link or a link to a non-file is refused either way.

### Fixed
- In a shallow clone whose history stops before the fork point, diff-aware gates now say
  so and name the fetch that fixes it (`fetch-depth: 0`, `GIT_DEPTH: 0`, or
  `git fetch --unshallow`) instead of calling the baseline unrelated or unreadable. The
  run still fails closed.
- A dry run is not a finish line: `npm publish --dry-run`, `git push --dry-run`,
  `git push -n`, `git commit --dry-run` and any matched command with `--dry-run` before
  `--` are allowed while gates are unmet, so an agent can check a release before it is
  done. `git commit -n` (which skips hooks) and `npm run release -- --dry-run` are still
  finish lines.
- Finish-line matching reads a here-document body as data: a commit message passed with
  `git commit -F- <<'EOF'` or a note written with `cat > notes.md <<EOF` no longer counts
  as a finish line because a line of it mentions `git push`. The body still counts when a
  shell may run it (`bash <<EOF`, `cat <<EOF | sh`, `ssh host <<EOF`), and the `$(...)`
  and backtick substitutions of an unquoted body still count.
- Diff-aware gates in a pull request are judged against the branch the request targets
  (`GITHUB_BASE_REF`, GitLab's `CI_MERGE_REQUEST_TARGET_BRANCH_NAME`, Bitbucket's
  `BITBUCKET_PR_DESTINATION_BRANCH`), not origin's default branch. A request stacked on
  another branch could pass a `no-fewer` gate after dropping test cases, because the
  count was compared with the default branch. A target that is not in the checkout
  fails closed with a fetch hint; `--base` and `SKILLGATE_BASE` still win.
  **Upgrade note:** a pull-request CI job that runs `skillgate check` from a shallow
  checkout (`actions/checkout`'s default `fetch-depth: 1`) now stops with exit 2 and
  "the pull request's target branch ... is not in this checkout". Fix: set
  `fetch-depth: 0` on `actions/checkout`, or fetch the target branch before the check
  (`git fetch origin "$GITHUB_BASE_REF"`). The workflow from
  `skillgate install github-actions` already fetches full history.
- Pattern gates (`absent`, `file-contains`, `no-new`, `no-fewer`, `commit-messages`)
  match under the run deadline: a pattern that backtracks catastrophically fails its
  gate with a reason naming the file instead of wedging the hook past its timeout.
  Matching costs about 0.35 ms more per scanned file.
- `skillgate log` streams decision logs, skips invalid record shapes without losing
  valid neighboring records, and counts event names such as `__proto__` correctly.
- `skillgate explain --commands <log>` skips a truncated or corrupt decision-log record
  instead of replaying its JSON text as a command, and reports how many lines it skipped
  (`skipped` in `--json`).
- The `commit-messages` gate drops the `g` and `y` flags, as `absent` and `no-new` do,
  so a matching subject no longer fails because the previous match moved `lastIndex`.

## 0.16.0 - 2026-10-23

### Added
- `skillgate install codex --stop` and `skillgate install copilot-cli --stop` register
  a Stop hook, so Codex and Copilot CLI agents cannot end a turn while gates fail.
  Both accept the same `--format claude-stop` answer as Claude Code.
- `copilot-cli` install target: `.github/hooks/skillgate.json` with a fail-closed
  `PreToolUse` hook on `Bash` (plus `gatedTools`), read by GitHub Copilot CLI and its
  cloud agent. `doctor copilot-cli` verifies it; `install all` includes it.
- `doctor` reports a hook that is registered but switched off: `disableAllHooks` in
  `.claude/settings.json` or `.claude/settings.local.json`, or `[features] hooks = false`
  in `.codex/config.toml`.
- `doctor` reports a hook, pre-commit entry or workflow pinned to another Skillgate
  version than the one running, with the `install` command that fixes it.
- `skillgate init --preset regression`: no test case or test file removed, no new
  skipped or focused tests, CI workflows and agent instruction files unchanged versus
  the base ref.
- `check --format github` also writes a result table to `$GITHUB_STEP_SUMMARY`.
- `skillgate <command> --help` and `skillgate help <command>` print that command's
  usage and flags.

### Changed
- `skillgate install github-actions` upgrades an installed Skillgate workflow in
  place: the package pin, the pinned checkout and setup-node actions, and a Node 18
  or 20 line move to Node 22. New workflows use setup-node v7.1.0 and Node 22.

### Fixed
- `skillgate <command> --help` no longer runs the command: `scaffold --help` wrote
  evidence templates, `zk-keygen --help` wrote a key pair and `check --help` ran
  every gate.
- A flag that takes a value and is given none (`--cwd` last, `--receipt --json`) is a
  usage error with exit 2. `--cwd` crashed with a stack trace, and `--receipt --json`
  wrote a receipt named `--json`. A bare `--template` or `--threshold` is now an
  error too, instead of the generic template or a NaN threshold.

## 0.15.0 - 2026-10-16

### Added
- `pushed` gate: every local commit must be on the remote, meaning HEAD is contained in
  the branch's upstream or in `ref`. A missing upstream fails closed. Pair it with the
  stop hook so an agent cannot end its turn claiming it pushed.
- `commit-messages` gate: every non-merge commit subject between the base ref and
  HEAD must match `pattern`. Diff-aware and fails closed without a base.
- `evidence` gains `newerThan`: the evidence file must be newer than every file the
  glob matches, so a test log written before the last edit fails as stale.
- `level: warn` on any gate: a failure is reported (`!`, `status: "warn"`, a
  `warning:` reason) but never fails the run, blocks a finish line or holds a phase.
- `skillgate verify-receipt <file>`: recomputes the snapshot for the current files,
  policy and base, and exits 0 only when the receipt matches and records a pass.
  Receipts now record the `--timeout` and `--command` they were written with.
- `instruction-refs` checks `npm run`/`pnpm run`/`yarn run`/`bun run` script references
  in code spans and code blocks against the nearest `package.json`.

### Fixed
- Finish-line matching unwraps `timeout`, `nice`, `ionice`, `stdbuf`, `xargs`, `watch`,
  `doas` and `find -exec`, so `timeout 60 git push` or `xargs git push` no longer
  slip past a hook.
- A program or subcommand decided at run time fails closed: `git $(echo push)` and
  `git "$SUB"` match every `git` pattern. `g=git; $g push` and `"$(which git)" push`
  resolve to `git push`.
- A command segment that only assigns a variable (`FOO=1; ls`) no longer crashes
  command analysis, which had made `gate` block harmless commands with an error.
- `skillgate canonical` takes effect. `drift`, `diff-instructions` and
  `instruction-sync` compare against the file it names, and `sync` seeds a missing
  AGENTS.md from it.

## 0.14.0 - 2026-10-09

### Added
- `unchanged` gate: files matching a glob that existed at the base ref must stay
  byte-identical. Protects snapshots, golden outputs, applied migrations and CI
  workflows from being edited to make a check pass. Line-ending normalization does
  not count as a change. Diff-aware and fails closed without a base.
- `deps-declared` gate: every package a JavaScript/TypeScript file imports must be
  declared in the nearest `package.json`. Catches imports that resolve only through
  hoisting or a global install. Builtins, relative paths, subpath imports and
  self-references are skipped; `allow` covers path aliases.
- `instruction-refs` gate: every `@import`, relative Markdown link and
  directory-qualified code-span path in the agent instruction files must exist.
  Failures point at the instruction file's line.
- `instruction-sync` gains `require`: listed tools (`claude-code`, `gemini-cli`, ...)
  must have their own instruction file in sync with or linked to the canonical one.
  The reason names a `CLAUDE.local.md` that turns off the AGENTS.md fallback.
  `skillgate sync --create <tools>` writes the missing `@AGENTS.md` pointers.
- `signed-commits` gate: every commit between the base ref and HEAD must be signed
  (`trust: signed`, the default) or carry a good, checkable signature (`trust: verified`).
- Command gates receive `SKILLGATE_CHANGED_FILES` (a file listing the changed,
  existing files, filtered by `when.changed`) and `SKILLGATE_CHANGED_COUNT`, so a
  linter can run on the diff. Both are unset when no base resolves.
- Decision log: `--log <file>` or `SKILLGATE_LOG` appends every `gate` and `check`
  verdict as a JSON line; `skillgate log` summarizes blocks per gate and blocked
  commands. Logs inside the worktree (outside `.git/`) are refused, and logging
  never changes a verdict.
- `skillgate explain --commands <file|->` replays a command list or a decision log
  against the current `finishLine` and names the gates each command would run.
  `explain --command` also lists those gates.

### Changed
- A passing `trivy` gate reports the vulnerabilities below the blocking severities
  (`not blocking: 12 HIGH`). One extra JSON scan runs after a passing vulnerability
  scan; it is informational and `summary: false` turns it off.
- `--cache` also reuses passing `unchanged` results.

## 0.13.1 - 2026-10-03

### Fixed
- Dependency checks parse Python manifests and lockfiles as TOML, include standard
  dependency groups and every Poetry group, and validate group includes. Invalid
  structures, unknown groups, duplicate normalized names and cycles fail closed.
- pnpm checks use the manifest's own importer, preventing dependencies from
  another workspace from satisfying the gate. Nested manifests discover shared
  workspace lockfiles, which also participate in receipt snapshots. Adjacent
  lockfiles and legacy flat root locks retain their existing precedence.

## 0.13.0 - 2026-10-03

### Fixed
- Phase requirements share the complete run's remaining time budget. Command
  output is capped before supervisor overflow, and completed Unix shells clean
  up background descendants. Installed agent hooks pass an internal run timeout
  below the host hook's timeout.
- Invalid explicitly requested Git baselines and unreadable historical trees
  fail closed instead of falling back to another branch or an empty file set.
  Unrelated histories require a usable common ancestor.
- Passing-result caches re-evaluate commands, security scanners, reviews,
  instruction selection, and dependency checks. Local snapshots include ignored
  gate inputs, branch/index state, and symlink file contents; malformed cache
  records are ignored. Receipts cannot overwrite gate inputs, and runs that
  change their snapshot cannot produce a passing receipt.
- Pre-commit hooks run on deletion-only commits. Reinstallation upgrades the
  existing Skillgate hook, preserves command flags, hook stages and other hooks,
  and `doctor` flags old wiring.
- Installed Claude Stop hooks use stdout JSON decisions, including a blocking
  fallback if the gate cannot launch. Missing-file diagnostics remain blocking.
- Hook installation is serialized per project, and complete configuration files
  are replaced atomically with their existing permissions preserved.
- Historical path matching uses the same glob syntax as disk scans, including
  character classes, extglobs, and newline-containing filenames.
- Nested workspace checks read historical contents using Git-root-relative paths.
- Evidence and pattern checks reject directories and unreadable file inputs.

### Breaking
- Re-run `skillgate install <target>` to upgrade existing hook commands. For a
  Claude Stop hook, use `skillgate install claude-code --stop`.
- `--cache` reports why fresh evaluation is required for gates with inputs outside
  its local snapshot. Choose receipt outputs outside the policy's input paths and
  globs, or exclude the output directory with the gate's `ignore` option.
- Correct invalid `--base` / `SKILLGATE_BASE` values and replace directory-shaped
  evidence with non-empty regular files.

## 0.12.0 - 2026-10-01

### Added
- `init --preset no-secrets` and optional `trufflehog` gate with verified credential
  detection, a private literal infrastructure-name denylist, staged-file checks,
  bounded execution, and redacted output. TruffleHog remains an external optional binary.
- Optional `review` report gate and `review-snapshot` command for OCR-managed or
  delegated reviews. Reports must complete without findings or warnings and match
  the working/staged snapshot. This is explicitly a trusted reviewer attestation.
- Processbench-style real-PR regression evidence and external-gate setup documentation.

### Fixed
- Invalid opencode policies now block unknown/MCP publish tools while keeping
  built-in file-repair tools available.
- External gates always re-evaluate with `--cache`; phase evaluation carries the
  complete policy when checking a review report.

### Documentation
- Added a Worktrunk pre-merge hook recipe using the existing worktree-local policy
  discovery, with an explicit merge target for diff-aware gates.

## 0.11.0 - 2026-09-25

### Added
- `phase` gate: ordered phases, each with `requires` (ids of other gates). Being in a
  phase requires the gates of that phase and every earlier one to pass when checked.
  The active phase is read from a plain marker file (`.skillgate/phase` by default), and
  no state is stored or signed, so a phase can't be claimed without doing the work.
  `skillgate phase` shows each phase's status, and `skillgate phase <id>` moves to a phase
  only if its requirements pass.
- `gatedTools`: agent tool names (globs) that cross the finish line like `finishLine`
  commands, such as MCP tools that publish or deploy. `skillgate gate` judges them from
  the Claude Code, Codex and Gemini CLI hook payload (or `--tool <name>`), and the
  opencode plugin checks them in `tool.execute.before`. `install` adds them to the hook
  matcher, and `doctor` flags a hook that does not cover them.
- `when.tool` scopes a gate to gated tools, alongside `when.command`.

### Changed
- In the opencode plugin, an invalid policy still blocks shell commands but no longer
  blocks other tools, so the agent can still edit the policy to fix it.

## 0.10.1 - 2026-09-25

### Fixed
- Diff-aware gates (`no-new`, `no-fewer`, `no-deleted`) and `when.changed` work on a
  repository's first commit: with no commits on any ref and no base requested, the base is
  the empty tree. An explicit `--base` or `SKILLGATE_BASE` that does not resolve still fails
  closed, and a repository with any history always resolves against a real ref.

## 0.10.0 - 2026-09-25

### Added
- `skillgate install codex`, `install gemini-cli` and `install cursor` register the gate in
  each agent's own pre-shell hook (`.codex/hooks.json` PreToolUse, `.gemini/settings.json`
  BeforeTool, `.cursor/hooks.json` beforeShellExecution with `failClosed`), and `doctor`
  verifies them.
- `skillgate gate --format cursor|gemini` answers in Cursor's permission JSON and Gemini
  CLI's decision JSON. Both formats fail closed with a deny on errors.
- `skillgate gate --event stop` and `skillgate install claude-code --stop` gate the end of
  the agent's turn. If the worktree has changes and a gate fails, the Stop hook refuses to
  stop and sends the failing gates back as the reason. A clean worktree always passes.
- Conditional gates: an optional `when` block with `command`, `changed` and `branch` lists.
  A gate whose condition does not hold is reported as `skipped` and never blocks. If a
  condition cannot be decided, the gate runs. `skillgate check --command "<cmd>"` evaluates
  the gates required for that finish line.
- `no-fewer` gate: the count of pattern matches across a glob must not drop versus the base
  ref. It catches test cases deleted from files that still exist.
- `deps-locked` gate: every dependency declared in `package.json` (npm, pnpm, yarn, bun
  lockfiles) or `pyproject.toml` (uv, Poetry, PDM lockfiles) must be in the lockfile. It
  works offline.
- `skillgate check --format github` emits an error annotation for each failing gate,
  anchored to the file and line it names. The `install github-actions` workflow uses it.
- Gate results carry a `location` (file and line) where the gate can point at one.
- A `skillgate` agent skill and Claude Code plugin manifest, so the CLI installs into an
  agent in one command (`npx skills add renezander030/skillgate`, or
  `/plugin marketplace add renezander030/skillgate`). The skill covers the audit-first
  order, `install`/`doctor` wiring, `check` before reporting work finished, `verify-patch`,
  the gate types, and the rule that a blocking gate is fixed rather than bypassed.

### Changed
- Agent hooks from `install` are fail-closed and time-bounded: `|| exit 2` turns any
  failure to run the gate into a block, and hooks get a 600-second budget. `install`
  upgrades an existing Skillgate hook in place, and `doctor` flags one that would fail
  open. The contrib Claude Code hook scripts map every non-block failure to exit 2 as well.
- Pattern gates (`file-contains`, `absent`, `no-new`, `no-fewer`) read at most `maxBytes`
  per file (default 10 MiB). They fail on larger files instead of reading them and stop at
  the run's timeout, reporting how many files they scanned.
- `audit` against the built-in defaults treats a default glob that matches nothing as a
  pass.

### Breaking
- `absent`, `no-new`, `no-fewer` and `no-deleted` gates fail when their glob matches no
  files. Before this release, a mistyped glob passed as a silent no-op. Fix the glob, or
  set `allowEmpty: true` where an empty match is expected.
- Pattern gates fail on files larger than 10 MiB. Add such files to `ignore`, or raise
  `maxBytes`.

## 0.9.0 - 2026-09-18

### Added
- `skillgate install <claude-code|opencode|github-actions|pre-commit|all>` and
  `skillgate doctor <target|all>` for idempotent hook setup and policy/integration
  health checks. Generated npm commands are pinned to the installed Skillgate version.
- `skillgate explain --command <cmd>` to inspect parsed shell segments and the exact
  finish-line pattern match without running gates.
- `skillgate check --receipt <file>` for versioned JSON execution receipts and
  `--cache` for exact-snapshot reuse of passing results. Failed runs are never cached.
- A native Claude Code PowerShell hook and a Windows CI job covering the supported CLI.
- Top-level `timeout` and `check --timeout <ms>` budgets for a complete gate run.
  Timed-out commands are supervised as process trees, and gates that cannot start are
  explicit blocking `not-run` results.

### Changed
- Policy loading now rejects unknown fields, unsupported gate types, duplicate IDs,
  invalid regexes, invalid option values, and newer unsupported spec versions before
  evaluation. A configured invalid policy fails closed in the OpenCode hook.
- Finish-line detection parses command segments, wrappers, options, nested shells,
  PowerShell commands, pipelines, and Windows executable suffixes. Quoted prose and
  unrelated subcommands no longer trigger a match.
- Policy discovery walks upward to the active Git worktree boundary and evaluates all
  relative paths from the policy-owning workspace.
- Coverage thresholds are scoped to shipped source files, so gate commands spawned by
  tests cannot dilute the report with package-manager internals.
- Lead the README with the existing commit-gate demo and one-command audit, followed by a link to the maintainer's GitHub profile.

### Breaking
- `finishLine` entries are command prefixes rather than arbitrary substrings. Existing
  entries such as `git commit`, `git push`, and `npm publish` continue to work. Replace
  partial-word patterns with the full executable and subcommand, and use
  `skillgate explain --command <cmd>` to verify migrations.
- Policies with unknown fields or invalid values that older builds ignored now fail
  validation before any gate runs.

## 0.8.0 - 2026-09-06

### Added
- Experimental `skillgate fhe-metrics` commands for adding gate pass/total counts from
  3–128 private repositories while the collector sees only ciphertext, then decrypting one
  declared fleet percentage against an expected contributor count. The optional helper uses
  a fixed, shallow Lattigo BGV circuit and requires Go 1.25+; it is not an audited service or
  an arbitrary-depth FHE engine.

## 0.7.0 - 2026-09-06

### Added
- `skillgate zk-keygen`, `zk-policy-id`, `zk-prove`, and `zk-verify` — issue and verify
  challenge-bound BBS selective-disclosure proofs that reveal only `PASS` and an approved
  policy hash while hiding the private repository snapshot, gate details, evidence, reasons,
  and count. The commands fail closed on a failing gate, wrong signer, wrong policy, replayed
  challenge, or altered proof. This is explicitly an experimental signer attestation, not a
  zkVM proof of the gate evaluator.

## 0.6.0 - 2026-07-25

### Added
- `skillgate verify-patch` — evaluate an agent's uncommitted patch in a fresh, network-off
  clone of the repo, run your definition of done against the patched tree, and block apply on
  failure. The spec is read from the committed HEAD, so a patch cannot weaken the gates that
  judge it, and a patch that modifies the definition of done never auto-applies (it requires an
  explicit `--override "<reason>"`). Checks run under a rootless pid/net namespace with hard
  timeouts, degrading to env-only network blocking where namespaces are unavailable.
- `skillgate verify-apply` — land a verified patch into the real repo, only after `verify-patch`
  passed (staleness-guarded) or with an explicit, recorded override.
- `skillgate gate` — harness-neutral entrypoint: pipe in (or pass `--command`) the command an
  agent is about to run and get back allow/block (exit 0 allow, 2 block). Reads a Claude Code
  PreToolUse hook JSON payload or a raw command from stdin; fails closed on error unless
  `--allow-on-error`.
- `--pin` / `--base <ref>` — read the spec from the base ref instead of the working tree, so a
  change under review cannot edit or delete the policy it is judged by (fails closed when no
  base or pinned spec resolves).
- Diff-aware regression gates `no-new` and `no-deleted`, which judge a change against a base ref.
- `trivy` gate type — run a Trivy scan as a gate for vulnerabilities and misconfigurations.
- Agent-reliability gate pack and `docs/agent-reliability-checklist.md`.

### Docs
- `docs/finish-line-gates-vs-push-guards.md` — positioning of finish-line gates versus push guards.

## 0.5.0 - 2026-06-27

### Added
- `skillgate scaffold` — generates `.skillgate/evidence/` directory with stack-specific
  evidence file templates (`generic`, `react`, `ts-lib`, `python`). The agent must write
  these files (test output, lint report, self-review) before crossing the finish line.
  `--template` selects the stack; `--update-agents` appends workflow instructions to
  AGENTS.md / CLAUDE.md.
- `skillgate diff-instructions` — shows line-level diff between drifted instruction
  files (CLAUDE.md, AGENTS.md, …) rather than just a similarity percentage. Makes drift
  actionable, not just visible.
- `skillgate canonical <file>` — sets which instruction file is the single source of
  truth by writing `.skillgate/canonical-instructions.txt`.
- `skillgate init` now includes the `instruction-sync` gate and a commented-out
  `evidence` gate example by default — drift detection and evidence workflow are ready
  from the first `init`.
- `lineDiff()` and `formatDiff()` in `drift.ts` — reusable diff utilities for showing
  line-level changes between instruction files.

### Changed
- `init` template modernized: `instruction-sync` is an active gate; `evidence` appears
  as a commented-out example ready to uncomment.

## 0.4.0 - 2026-06-16

### Added
- Optional `version:` field in `done.yaml` for spec-format compatibility: an older skillgate meeting a newer spec now warns instead of silently misreading gates (`SPEC_VERSION` exported from `spec.ts`).
- JSON Schema at `schema/done.schema.json`; generated and example specs carry a `# yaml-language-server:` modeline for editor autocomplete and validation. Schema ships in the npm package.
- `docs/`: quickstart, spec reference, recipes, architecture, and a compatibility/deprecation policy (including the documented exit-code contract).
- Community health files: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue templates, and a pull-request template.
- Tag-driven release workflow (`npm publish --provenance` + GitHub Release from the CHANGELOG section).
- `test/e2e.test.ts`: the CLI is now covered end-to-end as a real process; `test/spec.test.ts` covers spec loading and versioning.

### Changed
- CI runs a Node 18/20/22 matrix, pins all actions to commit SHAs, and enforces coverage thresholds via `npm run test:coverage`.
- Added Dependabot for npm and GitHub Actions.

## 0.3.0

### Added
- `skillgate audit` — a zero-config, read-only one-shot: run it against any repo and see which gates your agent could cut, with no `.skillgate/done.yaml` required (audits against built-in defaults without writing to the repo).
- `contrib/claude-code/` — a Claude Code definition-of-done hook kit (finish-line-aware `PreToolUse` hook + settings + starter spec).
- `contrib/loop-gate/` — `loop-until-done.sh`, a retry loop whose stop condition is `skillgate check`, not the model's own claim.

### Changed
- README leads with a one-command `audit` walkthrough; install section reworked into tiered variants (npx / npm / Docker / self-hosted VPS); the starter-spec example now matches what `init` actually writes.

## 0.2.0

### Added
- Initial release: deterministic gate evaluator (`file-exists`, `file-contains`, `absent`, `command`, `evidence`).
- `skillgate` CLI: `check`, `init`, `--json`, `--cwd`.
- opencode plugin that denies finish-line commands until gates pass.
- `contrib/` adapters for pre-commit and GitHub Actions.
- `instruction-sync` gate type + `drift` / `sync` commands: detect and end AI instruction-file drift across CLAUDE.md, AGENTS.md, Cursor, Copilot, Gemini, Cline, Windsurf and Junie. Folds in the former standalone `adrift` tool.
