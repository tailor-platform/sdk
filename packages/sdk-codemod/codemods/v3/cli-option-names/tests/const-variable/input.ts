import { deploy } from "@tailor-platform/sdk/cli";

const options = { workspaceId: "ws", yes: true, noCache: true };
const base = { workspaceId: "ws" };
await deploy(options);
await deploy({ ...base, noValidate: true });
console.log(options.workspaceId);
