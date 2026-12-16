import { deploy as release, type DeployOptions as Options } from "@tailor-platform/sdk/cli";

await release({ yes: true });
const options: Options = { noCache: true };
await release(options);
