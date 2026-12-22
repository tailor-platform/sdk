import type { KnipConfig } from "knip";

export default {
  ignore: [
    // Copied into dist by tsdown.config.ts and read at runtime, never imported.
    "src/viewer-assets/**",
    "src/__fixtures__/**",
  ],
  ignoreBinaries: ["knip", "publint"],
  treatConfigHintsAsErrors: true,
} satisfies KnipConfig;
