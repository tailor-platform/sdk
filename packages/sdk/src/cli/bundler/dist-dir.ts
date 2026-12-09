import { readStringEnv } from "#/cli/args/env-vars";

export const getDistDir = (): string => readStringEnv("TAILOR_BUILD_OUTPUT_DIR");
