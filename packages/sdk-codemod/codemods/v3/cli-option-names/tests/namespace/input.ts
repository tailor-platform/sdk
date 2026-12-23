import * as cli from "@tailor-platform/sdk/cli";
import * as other from "./other";

await cli.deploy({ yes: true, noCache: true });
await cli.apply({ noValidate: false });
const options: cli.DeployOptions = { yes: false, dryRun: true };
await other.deploy({ yes: true });
const otherOptions: other.DeployOptions = { noCache: true };
