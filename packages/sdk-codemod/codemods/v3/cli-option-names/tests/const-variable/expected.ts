import { deploy } from "@tailor-platform/sdk/cli";

const options = { workspaceId: "ws", confirm: () => true, cache: false };
const base = { workspaceId: "ws" };
await deploy(options);
await deploy({ ...base, validate: false });
console.log(options.workspaceId);
