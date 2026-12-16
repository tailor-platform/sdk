import { deploy } from "@tailor-platform/sdk/cli";

await deploy({ workspaceId: "ws", confirm: () => true, validate: false, cache: true });
await deploy({
  dryRun: true,
});
await deploy({});
await deploy({ dryRun: true });
await deploy({ dryRun: true });
await deploy({
  // Skip the cache on CI.
  cache: !(process.env.CI === "true"),
  validate: !!strict,
});
await deploy({ validate: !(a || b), cache: !await shouldSkip() });
await deploy({ validate: !noValidate, cache: !settings.noCache });
await deploy({ workspaceId: "ws" });
await deploy();
