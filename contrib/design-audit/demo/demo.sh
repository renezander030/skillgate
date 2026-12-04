#!/usr/bin/env bash
# Demo: skillgate blocks a commit while Impeccable finds design anti-patterns,
# then lets it through once the page is fixed. Needs Node 18.19+ and network
# access for the first `npx impeccable` download.
#
#   ./demo.sh                 # uses npx @reneza/skillgate@latest
#   SKILLGATE="node /path/to/dist/src/cli.js" ./demo.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
skillgate="${SKILLGATE:-npx -y @reneza/skillgate@latest}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/.skillgate" "$work/src"
cp "$here/../done.yaml" "$work/.skillgate/done.yaml"
cd "$work"

echo "== 1. An agent ships a page with the usual AI tells"
cp "$here/before.html" src/index.html
if $skillgate check; then
  echo "unexpected: the gate passed"; exit 1
fi
echo "-> blocked: the commit does not happen"

echo
echo "== 2. The page is fixed: solid colours, full border, h1 then h2, plain copy"
cp "$here/after.html" src/index.html
$skillgate check
echo "-> passed: the commit goes through"
