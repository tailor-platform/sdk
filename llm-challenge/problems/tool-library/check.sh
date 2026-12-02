#!/bin/sh
# Runs in the container after the solver. Exits non-zero when any check fails.
# Works on a copy, because generating migrations writes files.
cp -a /workspace /tmp/check && cd /tmp/check || exit 1
status=0
check() {
  echo "== $1"
  shift
  "$@" || { echo "FAILED"; status=1; }
}

check "generated files are current" sh -c '
  cp -r src/generated /tmp/generated
  pnpm generate && diff -r /tmp/generated src/generated'
check "types" pnpm typecheck
check "tests" pnpm test
check "a data migration exists" sh -c 'ls migrations/*/migrate.ts'
check "migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "migrations cover the tables" sh -c '
  before=$(ls migrations)
  pnpm migration:generate --yes
  test "$before" = "$(ls migrations)"'
exit $status
