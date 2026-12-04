# Design audit before ship

Block a commit, push or publish while the UI in the change still carries the usual
AI-generated tells: gradient text, purple gradients, a coloured bar down one side of
a rounded card, skipped heading levels, low contrast, buzzword copy.

The gate runs the detector from [Impeccable](https://github.com/pbakaus/impeccable):
62 deterministic rules, no model and no API key. Impeccable's `audit` and `critique`
commands are chat skills for your agent; `impeccable detect` is the part a script can
run, and it reports through its exit code:

| Exit | Meaning | Gate |
|------|---------|------|
| `0` | no findings | passes |
| `2` | findings | blocks |
| `1` | a target could not be scanned | blocks |

## Setup

Copy [`done.yaml`](done.yaml) to `.skillgate/done.yaml` and run `npx @reneza/skillgate check`,
or add the gate to an existing `.skillgate/done.yaml`:

```yaml
- id: design-audit
  description: Impeccable design audit finds no anti-patterns in changed UI files
  type: command
  run: 'if [ -n "$SKILLGATE_CHANGED_FILES" ]; then set --; while IFS= read -r file; do set -- "$@" "./$file"; done < "$SKILLGATE_CHANGED_FILES"; [ "$#" -eq 0 ] || npx -y impeccable@4.12.1 detect "$@"; else npx -y impeccable@4.12.1 detect src/; fi'
  timeout: 120000
  when:
    changed: ["**/*.{html,css,jsx,tsx,vue,svelte}"]
```

With a base ref (`--base`, `SKILLGATE_BASE`, or the branch a pull request targets), the
gate scans only the UI files the change touches, and a change with none is skipped.
Without a base it scans `src/`; change that path to your own source folder. The first
run downloads Impeccable's engine binary into `~/.impeccable/bin/`. The version is
pinned so the verdict changes only when you bump it.

Run `npx impeccable detect <file>` to see every finding with its line and fix hint.
To accept a rule on purpose, such as your brand font, use Impeccable's own ignores
(`npx impeccable ignores add-value overused-font Inter --reason "Brand font"`) rather
than loosening the gate.

Source files such as JSX and TSX get the pattern rules only. Rules that need a rendered
page, such as contrast on real backgrounds, run when you point `detect` at a URL; add a
second gate against your dev server if you want those too.

## Demo

```sh
./demo/demo.sh
```

The script builds a throwaway project from `demo/before.html`, a page with eight
anti-patterns, and the check blocks. It then swaps in `demo/after.html`, the same page
with solid colours, a full border, an `h1` then `h2` and plain copy, and the check passes:

```text
== 1. An agent ships a page with the usual AI tells
  ✗ design-audit  `...` failed:  8 anti-patterns found.

✗ 1 of 1 gates unmet: design-audit
-> blocked: the commit does not happen

== 2. The page is fixed: solid colours, full border, h1 then h2, plain copy
  ✓ design-audit  `...` exited 0

✓ all 1 gates passed
-> passed: the commit goes through
```

Impeccable is one adapter here: the same `command` gate works with any checker that
exits nonzero on a finding.
