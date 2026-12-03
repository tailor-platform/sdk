import type { KnipConfig } from "knip";

export default {
  // oxlint runs tsrs-lint from node_modules/.bin but declares only oxlint-tsgolint as a peer.
  // open is imported by @tailor-platform/shared, which is bundled in; it must stay external because it reads its xdg-open file at run time.
  ignoreDependencies: ["tsrs", "open"],
  ignoreBinaries: ["knip", "publint"],
  treatConfigHintsAsErrors: true,
} satisfies KnipConfig;
