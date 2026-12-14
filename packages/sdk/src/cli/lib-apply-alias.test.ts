import { expect, expectTypeOf, test } from "vitest";
import { apply, deploy, type ApplyOptions, type DeployOptions } from "./lib";

test("apply and ApplyOptions stay aliases of deploy and DeployOptions until v3 removes them", () => {
  // oxlint-disable-next-line typescript/no-deprecated -- The deprecated alias is what this test covers.
  expect(apply).toBe(deploy);
  // oxlint-disable-next-line typescript/no-deprecated -- The deprecated alias is what this test covers.
  expectTypeOf<ApplyOptions>().toEqualTypeOf<DeployOptions>();
});
