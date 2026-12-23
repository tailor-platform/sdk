import { deploy } from "@tailor-platform/sdk/cli";

await deploy({ workspaceId: "ws", yes: true, noValidate: true, noCache: false });
await deploy({
  dryRun: true,
  yes: false,
});
await deploy({ yes: false });
await deploy({ dryRun: true, yes: false });
await deploy({ yes: false, dryRun: true });
await deploy({
  // Skip the cache on CI.
  noCache: process.env.CI === "true",
  "noValidate": !strict,
});
await deploy({ noValidate: a || b, noCache: await shouldSkip() });
await deploy({ noValidate, noCache: settings.noCache });
await deploy({ workspaceId: "ws" });
await deploy();
