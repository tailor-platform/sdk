import { deploy, type DeployOptions } from "@tailor-platform/sdk/cli";

const options = { workspaceId: "ws", configPath: ["a/tailor.config.ts", "b/tailor.config.ts"] };
await deploy(options);
console.log(options.workspaceId);
const typed: DeployOptions = { configPath: ["c/tailor.config.ts", "d/tailor.config.ts"] };
const checked = { configPath: ["e/tailor.config.ts", "f/tailor.config.ts"] } satisfies DeployOptions;
