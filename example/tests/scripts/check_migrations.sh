#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

before=$(find migrations -type f | sort)
tailor tailordb migration generate -c tailor.config.ts --yes
after=$(find migrations -type f | sort)

if [ "$before" != "$after" ]; then
  echo
  echo "example/migrations does not record the current example tables. 'tailor tailordb migration generate' wrote:"
  comm -13 <(printf '%s\n' "$before") <(printf '%s\n' "$after") | sed 's/^/  example\//'
  echo "Commit these files. To give the migration a description, delete its new directory and run"
  echo "'pnpm exec tailor tailordb migration generate --name <description>' in example/ instead."
  exit 1
fi
