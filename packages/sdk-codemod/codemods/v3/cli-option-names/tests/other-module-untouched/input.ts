import { deploy } from "./deploy-helpers";
import type { DeployOptions } from "./types";
import * as cli from "@tailor-platform/sdk/cli";

await deploy({ yes: true, noCache: true });
const options: DeployOptions = { noValidate: true };
await cli.migrateGenerate({ yes: true });
