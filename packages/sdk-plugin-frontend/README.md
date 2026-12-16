# Frontend Plugin

`frontendPlugin` builds frontend assets and uploads them to Static Websites after
`tailor deploy` applies your application. It can provide deployed URLs and public
OAuth client IDs as build environment variables.

## Installation

```sh
pnpm add -D @tailor-platform/sdk-plugin-frontend
```

Use an SDK version whose `onDeployed` hooks receive `staticWebsites`. When testing a PR before
that SDK release, install both the SDK and frontend plugin from the same
`pkg.pr.new` commit.

## Further reading

- [Frontend Plugin](https://github.com/tailor-platform/sdk/blob/main/packages/sdk/docs/plugin/frontend.md) — usage guide: configuration, build environment variables, `build` functions, existing-asset uploads, and deploy behavior.
