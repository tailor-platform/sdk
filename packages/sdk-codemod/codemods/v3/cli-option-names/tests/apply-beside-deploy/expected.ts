import { apply, deploy, type ApplyOptions } from "@tailor-platform/sdk/cli";

await apply({ confirm: () => true });
await deploy({ cache: false });
const legacy: ApplyOptions = { validate: false };
