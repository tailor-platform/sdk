import { apply, deploy, type ApplyOptions } from "@tailor-platform/sdk/cli";

await apply({ yes: true });
await deploy({ noCache: true });
const legacy: ApplyOptions = { noValidate: true };
