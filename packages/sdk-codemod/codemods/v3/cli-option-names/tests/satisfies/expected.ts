import type { BuildOnlyDeployOptions, DeployOptions } from "@tailor-platform/sdk/cli";

export const options = { confirm: () => true, validate: false } satisfies DeployOptions;
export const buildOnly: BuildOnlyDeployOptions = { buildOnly: true, cache: false };
export default { cache: true } satisfies DeployOptions;
