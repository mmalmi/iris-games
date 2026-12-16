#!/bin/sh
set -eu
commit=$(git rev-parse --verify HEAD)
# A clean build worktree must contain the exact local and published master commit.
test "$(git rev-parse --verify refs/heads/master)" = "$commit"
test -z "$(git status --porcelain)"
test "$(git ls-remote origin refs/heads/master | cut -f1)" = "$commit"

: "${IRIS_NATIVE_RELEASE_GATE:?Set IRIS_NATIVE_RELEASE_GATE to the approved Iris Apps native-release-gate.mjs}"
publisher=$(node --input-type=module -e "import { IRIS_GIT_OWNER } from './src/site-links.ts'; console.log(IRIS_GIT_OWNER)")
test "$("${HTREE_BIN:-htree}" user | awk 'NR==1 {print $1}')" = "$publisher"

pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm test:parity
pnpm build
pnpm e2e

test "$(git rev-parse HEAD)" = "$commit"
test "$(git rev-parse --verify refs/heads/master)" = "$commit"
test -z "$(git status --porcelain)"
test "$(git ls-remote origin refs/heads/master | cut -f1)" = "$commit"
echo "Deploying $commit"
find dist -type f | LC_ALL=C sort | while read -r file; do shasum -a 256 "$file"; done
node "$IRIS_NATIVE_RELEASE_GATE" --dist dist --tree games --entry / --entry /create.html --unencrypted
wrangler pages deploy dist --project-name iris-worlds --branch master --commit-hash "$commit"
