import * as cli from "@tailor-platform/sdk/cli";
import * as other from "./other";

const options: cli.ApplyOptions = { dryRun: true };
const otherOptions: other.ApplyOptions = { dryRun: true };
await cli.apply(options);
other.apply(otherOptions);
const log = console.log.apply.bind(console.log);
log.apply(null, ["done"]);
