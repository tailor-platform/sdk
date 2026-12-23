import { assertType, describe, expectTypeOf, test } from "vitest";
import {
  type AppliedDeployResult,
  type BuildOnlyDeployResult,
  deploy,
  type DeployResult,
  type DeployRunWarning,
  type DryRunDeployResult,
} from "./deploy";
import type { CLIWarning } from "#/cli/errors/warnings";

type DeployWarning =
  | DryRunDeployResult["warnings"][number]
  | NonNullable<AppliedDeployResult["warnings"]>[number];

describe("deploy() warnings", () => {
  test("narrow by type to the fields of each warning", () => {
    const fields = (warning: DeployWarning) => {
      if (warning.type === "unmanaged") expectTypeOf(warning.resourceType).toBeString();
      if (warning.type === "missingDependentApp") expectTypeOf(warning.appId).toBeString();
      if (warning.type === "workspaceSdkVersionNotRecorded") {
        expectTypeOf(warning.context.error).toBeString();
        // oxlint-disable-next-line typescript/no-deprecated -- the deprecated field keeps its type until v3
        expectTypeOf(warning.details).toBeString();
      }
      if (warning.type === "onAppLabelsDropped") expectTypeOf(warning.context.name).toBeString();
      if (warning.type === "migrationNotice") expectTypeOf(warning.context.namespace).toBeString();
      if (warning.type === "typeDefinitionsFailed") {
        expectTypeOf(warning.context.configPath).toBeString();
      }
      if (warning.type === "appIdMissing") {
        expectTypeOf(warning.context.lockKey).toEqualTypeOf<string | undefined>();
      }
    };
    assertType<(warning: DeployWarning) => void>(fields);
  });

  test("reject a message-shaped warning of a type whose warnings carry their own fields", () => {
    // @ts-expect-error an `unmanaged` warning names its resource in fields of its own
    assertType<CLIWarning>({ type: "unmanaged", message: "" });
  });

  test("leave out of CLIWarning every type a deploy reports with fields of its own", () => {
    type FieldWarning = Exclude<
      NonNullable<AppliedDeployResult["warnings"]>[number],
      DeployRunWarning
    >;
    expectTypeOf<Extract<FieldWarning["type"], CLIWarning["type"]>>().toBeNever();
  });

  test("require the context a deploy result types for a migration notice", () => {
    // @ts-expect-error a migration notice names its migration in `context`
    assertType<CLIWarning>({ type: "migrationNotice", message: "" });
  });

  test("reject a context key that a warning's type does not have", () => {
    assertType<CLIWarning>({
      type: "appIdMissing",
      message: "",
      // @ts-expect-error an app id warning names its lock entry `lockKey`
      context: { configPath: "tailor.config.ts", lockkey: "app" },
    });
  });
});

describe("deploy() overloads", () => {
  test("keep their results for a comma-separated configPath", () => {
    // oxlint-disable-next-line typescript/no-deprecated -- the deprecated form keeps working until v3
    expectTypeOf(deploy({ buildOnly: true, configPath: "a.config.ts,b.config.ts" })).toEqualTypeOf<
      Promise<BuildOnlyDeployResult>
    >();
    // oxlint-disable-next-line typescript/no-deprecated -- the deprecated form keeps working until v3
    expectTypeOf(deploy({ configPath: "a.config.ts,b.config.ts" })).toEqualTypeOf<
      Promise<DeployResult>
    >();
  });
});
