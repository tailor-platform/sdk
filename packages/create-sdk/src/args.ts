import { arg } from "@politty/zod";
import { z } from "zod";

// strip unknown keys
export const createSdkArgs = z.object({
  name: arg(z.string().optional(), {
    positional: { named: true },
    description: "Project name",
  }),
  // Also accepted as the second positional so that
  // `npm create @tailor-platform/sdk my-app --template hello-world` (without `--`),
  // where npm consumes `--template` and forwards only `hello-world`, still picks the template.
  template: arg(z.string().optional(), {
    positional: { named: true },
    description: "Template name",
  }),
});
