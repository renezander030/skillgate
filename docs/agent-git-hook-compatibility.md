# jcode and fx through the Git hook

Skillgate works at the Git pre-commit boundary for these tested agent releases:

| Harness | Version | Gate fails | Gate passes |
| --- | --- | --- | --- |
| [jcode](https://github.com/1jehuang/jcode) | 1.12.1 | Hook exits 1; no commit is created | Hook exits 0; a commit is created |
| [fx](https://github.com/vercel-labs/fx) | 0.0.21 | Hook exits 1; no commit is created | Hook exits 0; a commit is created |

Verified on Linux with Skillgate 0.19.2 on 2027-01-01. Both harnesses ran their
real shell tools against dummy repositories. fx retained auto permission mode.
The model was a deterministic local mock, so these results verify the Git
integration, rather than the behavior of any particular language model.

## Use the existing hook

The evaluator command is the same for either agent:

```sh
npx @reneza/skillgate check
```

Run that command from your existing pre-commit hook runner. For the pre-commit
framework, `skillgate install pre-commit` adds the configuration; run
`pre-commit install` to activate it. Keep the existing hooks when integrating it
into a repository that already uses a runner. A failing `check` returns 1 and
blocks the commit; a passing one returns 0.

This is Git-hook compatibility, with no native jcode or fx adapter. Commands
outside the Git finish line need their own enforcement. Local hooks are
bypassable; use a required CI check or server-side gate for enforcement outside
the agent's control.

## Reproduce the harness proof

Prerequisites: Python 3, Node.js, Git, the named agent binary, and a built source
checkout. The fixture creates its own repository, settings and local HTTP model
server under the supplied output directory. It uses no account or model key.

```sh
npm ci --ignore-scripts
npm run build
scratch=$(mktemp -d)
python3 contrib/agent-git-hook-smoke.py jcode --binary "$(command -v jcode)" --output "$scratch/jcode"
python3 contrib/agent-git-hook-smoke.py fx --binary "$(command -v fx)" --output "$scratch/fx"
```

Each run first attempts a commit with the required `READY` file absent, then
adds that file and attempts the commit again. `verification.json` records actual
hook exit codes and Git HEAD state. This distinguishes a Skillgate failure from
a command merely held by a harness's own permissions. The mock fx reviewer
permits only the exact dummy commit command in the fixture directory.

jcode can background a slow shell command after three seconds. The mock keeps
the turn alive until the hook records its result, so the proof checks command
completion. Personal agent settings and credentials remain outside the fixture.
