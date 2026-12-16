import * as cli from "@tailor-platform/sdk/cli";
import * as other from "./other";

await cli.deploy({ confirm: () => true, cache: false });
await cli.apply({ validate: true });
const options: cli.DeployOptions = { dryRun: true };
await other.deploy({ yes: true });
const otherOptions: other.DeployOptions = { noCache: true };
