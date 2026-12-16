import { deploy } from "@tailor-platform/sdk/cli";

await deploy({ configPath: 'a/tailor.config.ts,b/tailor.config.ts,', yes: true });
await deploy({ "configPath": `a/tailor.config.ts,
  b/tailor.config.ts` });
await deploy({ configPath: "a/tailor.config.ts,b/tailor.config.ts" as const });
await deploy({ configPath: "a\,b/tailor.config.ts,c\\,d/tailor.config.ts\ ,e.ts" });
