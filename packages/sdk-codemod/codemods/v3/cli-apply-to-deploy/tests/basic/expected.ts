import { deploy, type DeployOptions } from "@tailor-platform/sdk/cli";
import type { DeployOptions as Options } from "@tailor-platform/sdk/cli";
import * as other from "./other";

const options: DeployOptions = { workspaceId: process.env.WORKSPACE_ID };
const more: Options = { ...options, dryRun: true };
const otherOptions: other.ApplyOptions = {};
const steps = { apply: deploy, retry: { apply: 1 } };
type Run = typeof deploy;
await deploy(options);
await Promise.all([more].map(deploy));
steps.retry.apply;
export { deploy as release, type DeployOptions as ApplyOptions };
export { run as apply };
export { apply as localApply } from "./local";
export default deploy;
function run(): void {}
