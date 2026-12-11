import { apply, type ApplyOptions } from "@tailor-platform/sdk/cli";
import type { ApplyOptions as Options } from "@tailor-platform/sdk/cli";
import * as other from "./other";

const options: ApplyOptions = { workspaceId: process.env.WORKSPACE_ID };
const more: Options = { ...options, dryRun: true };
const otherOptions: other.ApplyOptions = {};
const steps = { apply, retry: { apply: 1 } };
type Run = typeof apply;
await apply(options);
await Promise.all([more].map(apply));
steps.retry.apply;
export { apply as release, type ApplyOptions };
export { run as apply };
export { apply as localApply } from "./local";
export default apply;
function run(): void {}
