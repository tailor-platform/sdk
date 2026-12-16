import { deploy as release, type DeployOptions as Options } from "@tailor-platform/sdk/cli";

await release({ confirm: () => true });
const options: Options = { cache: false };
await release(options);
