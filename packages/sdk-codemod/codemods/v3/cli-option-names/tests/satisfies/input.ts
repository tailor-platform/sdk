import type { BuildOnlyDeployOptions, DeployOptions } from "@tailor-platform/sdk/cli";

export const options = { yes: true, noValidate: true } satisfies DeployOptions;
export const buildOnly: BuildOnlyDeployOptions = { buildOnly: true, noCache: true };
export default { noCache: false } satisfies DeployOptions;
