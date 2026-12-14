import { deploy } from "@tailor-platform/sdk/cli";

await deploy({ configPath: "tailor.config.ts" });
await deploy({ configPath: ["a/tailor.config.ts", "b/tailor.config.ts"] });
await deploy({ configPath: `${root}/tailor.config.ts` });
await deploy({ configPath: paths.join(",") });
await deploy({ configPath });
await build({ configPath: "a/tailor.config.ts,b/tailor.config.ts" });
