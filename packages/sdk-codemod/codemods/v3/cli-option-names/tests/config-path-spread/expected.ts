import { deploy } from "@tailor-platform/sdk/cli";

const legacy = { noCache: true, configPath: ["c/tailor.config.ts", "d/tailor.config.ts"] };
await deploy({ ...legacy, dryRun: true });
const single = { configPath: "e/tailor.config.ts" };
await deploy({ ...single });
