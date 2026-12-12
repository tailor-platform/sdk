import { deploy, type DeployOptions } from "@tailor-platform/sdk/cli";

declare const flag: boolean;
declare const shared: DeployOptions;

await deploy({ yes: flag });
await deploy({ yes: await askUser() });
const yes = process.env.CI === "true";
await deploy({ yes });
await deploy({ ...shared, noCache: true });
await deploy({ [key]: true, noCache: true });
await deploy({ yes: true, confirm: () => false });
await deploy({ noCache: true, cache: true });
await deploy(shared);
export async function run(options: DeployOptions) {
  await deploy(options);
}
const reused: DeployOptions = { noValidate: true };
if (reused.noValidate) console.log("skipping validation");
const passed = { yes: true };
await deploy(passed);
record(passed);
