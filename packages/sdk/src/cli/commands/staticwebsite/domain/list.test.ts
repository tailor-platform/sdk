import { runCommand } from "@politty/zod";
import { CustomDomainStatus } from "@tailor-platform/tailor-proto/staticwebsite_resource_pb";
import { describe, expect, test } from "vitest";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { domainListCommand } from "./list";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { CustomDomainSchema } from "@tailor-platform/tailor-proto/staticwebsite_resource_pb";

function mockCustomDomains(customDomains: MessageInitShape<typeof CustomDomainSchema>[]) {
  platformLoginForTest({ workspaceId: testWorkspaceId });
  return fakeCliDeps({
    client: mockOperatorClient({ listCustomDomains: { customDomains } }),
  });
}

describe("staticwebsite domain list", () => {
  test("prints formatted domains in JSON mode", async () => {
    const deps = mockCustomDomains([
      {
        domain: "www.example.com",
        status: CustomDomainStatus.ACTIVE,
        trafficCnameTarget: "traffic.example.net",
        certificateCnameTarget: "cert.example.net",
      },
    ]);
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    const result = await runCommand(domainListCommand, ["my-site"], { deps });

    expect(result.error).toBeUndefined();
    expect(JSON.parse(stdout.output)).toEqual([
      {
        domain: "www.example.com",
        status: "active",
        trafficCnameTarget: "traffic.example.net",
        certificateCnameTarget: "cert.example.net",
      },
    ]);
  });

  test("emits an empty array in JSON mode when no custom domains exist", async () => {
    const deps = mockCustomDomains([]);
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    const result = await runCommand(domainListCommand, ["my-site"], { deps });

    expect(result.error).toBeUndefined();
    expect(stdout.output).not.toBe("");
    expect(JSON.parse(stdout.output)).toEqual([]);
  });

  test("prints no stdout output when empty outside JSON mode", async () => {
    const deps = mockCustomDomains([]);
    using stdout = captureStdout();
    using _stderr = captureStderr();

    const result = await runCommand(domainListCommand, ["my-site"], { deps });

    expect(result.error).toBeUndefined();
    expect(stdout.output).toBe("");
  });
});
