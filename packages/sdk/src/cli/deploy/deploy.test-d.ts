import { assertType, describe, expectTypeOf, test } from "vitest";
import type { CLIWarning } from "#/cli/errors/warnings";
import type { AppliedDeployResult, DryRunDeployResult } from "./deploy";

type DeployWarning =
  | DryRunDeployResult["warnings"][number]
  | NonNullable<AppliedDeployResult["warnings"]>[number];

describe("deploy() warnings", () => {
  test("narrow by type to the fields of each warning", () => {
    const fields = (warning: DeployWarning) => {
      if (warning.type === "unmanaged") expectTypeOf(warning.resourceType).toBeString();
      if (warning.type === "missingDependentApp") expectTypeOf(warning.appId).toBeString();
      if (warning.type === "workspaceSdkVersionNotRecorded")
        expectTypeOf(warning.details).toBeString();
      if (warning.type === "onAppLabelsDropped") expectTypeOf(warning.name).toBeString();
      if (warning.type === "migrationNotice") expectTypeOf(warning.context.namespace).toBeString();
      if (warning.type === "typeDefinitionsFailed") {
        expectTypeOf(warning.context.configPath).toBeString();
      }
    };
    assertType<(warning: DeployWarning) => void>(fields);
  });

  test("reject a message-shaped warning of a type whose warnings carry their own fields", () => {
    // @ts-expect-error an `unmanaged` warning names its resource in fields of its own
    assertType<CLIWarning>({ type: "unmanaged", message: "" });
  });
});
