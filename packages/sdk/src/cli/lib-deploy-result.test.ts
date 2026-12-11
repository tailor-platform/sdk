import { expectTypeOf, test } from "vitest";
import { deploy, type BuildOnlyDeployResult, type DeployResult } from "./lib";

test("deploy() resolves to the result its options can produce", () => {
  const buildOnly = () => deploy({ buildOnly: true });
  const dryRun = () => deploy({ dryRun: true });
  const applied = () => deploy();
  expectTypeOf(buildOnly).returns.resolves.toEqualTypeOf<BuildOnlyDeployResult>();
  expectTypeOf(dryRun).returns.resolves.toEqualTypeOf<DeployResult>();
  expectTypeOf(applied).returns.resolves.toEqualTypeOf<DeployResult>();
});
