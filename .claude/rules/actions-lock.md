---
paths:
  - ".github/workflows/**"
  - ".github/actions/**"
---

# GitHub Actions Lockfile

After changing a `uses:` in `.github/workflows/` or `.github/actions/`, regenerate `.github/workflows/actions.lock` with `pnpm actions:lock:update`. The lockfile header suggests plain `gh actions-lock`, which rewrites to tags the SHA pins that ghalint and zizmor require.
