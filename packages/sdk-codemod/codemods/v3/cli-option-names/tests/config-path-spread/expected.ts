import { deploy } from "@tailor-platform/sdk/cli";

const base = { workspaceId: "ws", configPath: ["a/tailor.config.ts", "b/tailor.config.ts"] };
await deploy({ ...base, validate: false });
await deploy({ ...base });
console.log(base.workspaceId);
const legacy = { noCache: true, configPath: ["c/tailor.config.ts", "d/tailor.config.ts"] };
await deploy({ ...legacy, dryRun: true });
const single = { configPath: "e/tailor.config.ts" };
await deploy({ ...single });
