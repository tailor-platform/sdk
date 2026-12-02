# Tailor Platform SDK

Monorepo for Tailor Platform SDK development.

## Prerequisites

See [package.json](package.json) for required Node.js and pnpm versions.

## Installation

```bash
pnpm install
```

## Development

```bash
# Run all tests
pnpm test

# Build all packages
pnpm build

# Type checking
pnpm typecheck

# Linting
pnpm lint
pnpm lint:fix

# Format code
pnpm format
pnpm format:check

# Run all checks (build, generate, format, and every check:* script in package.json)
pnpm check

# Check the CLI documentation and the tailor skill's docs page list
pnpm -C packages/sdk docs:check

# Update the CLI documentation and the tailor skill's docs page list, and copy the skill to skills/
pnpm -C packages/sdk docs:update
bash .github/scripts/sync-skills.sh
```

## Structure

See [Architecture](docs/architecture.md#overview) for the package layout.

## Release

Releases are managed by Changesets and automated through CI/CD.

```bash
# Create a changeset for your changes
pnpm changeset
```
