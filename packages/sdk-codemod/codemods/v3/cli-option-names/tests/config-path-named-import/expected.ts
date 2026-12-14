import { deploy } from "@tailor-platform/sdk/cli";

await deploy({ configPath: ["apps/a/tailor.config.ts", "apps/b/tailor.config.ts"] });
await deploy({ configPath: ['a/tailor.config.ts', 'b/tailor.config.ts'], confirm: () => true });
await deploy({ "configPath": [`a/tailor.config.ts`, `b/tailor.config.ts`] });
await deploy({ configPath: ["a/tailor.config.ts", "b/tailor.config.ts"] });
await deploy({ ...shared, configPath: ["a/tailor.config.ts", "b/tailor.config.ts"] });
