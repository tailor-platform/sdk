import type { KnipConfig } from "knip";

export default {
  // open is imported by @tailor-platform/shared, which is bundled in; it must stay external because it reads its xdg-open file at run time.
  ignoreDependencies: ["open"],
  ignoreBinaries: ["knip", "publint"],
  treatConfigHintsAsErrors: true,
} satisfies KnipConfig;
