#!/bin/sh
set -eu
commit=$(git rev-parse --verify HEAD)
test "$(git branch --show-current)" = master
test -z "$(git status --porcelain)"
test "$(git ls-remote origin refs/heads/master | cut -f1)" = "$commit"

pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm bench
pnpm e2e

test "$(git rev-parse HEAD)" = "$commit"
test -z "$(git status --porcelain)"
test "$(git ls-remote origin refs/heads/master | cut -f1)" = "$commit"
echo "Deploying $commit"
find dist -type f | LC_ALL=C sort | while read -r file; do shasum -a 256 "$file"; done
wrangler pages deploy dist --project-name iris-worlds --branch master --commit-hash "$commit"
