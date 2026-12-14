import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { runCommand } from "@politty/zod";
import { PATScope } from "@tailor-platform/tailor-proto/auth_resource_pb";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { listCommand } from "./list";

describe("user pat list", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({
      profiles: { dev: { workspaceId: testWorkspaceId }, prod: { workspaceId: testWorkspaceId } },
    });
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "dev");
    vi.clearAllMocks();
    deps = fakeCliDeps({
      client: mockOperatorClient({
        listPersonalAccessTokens: {
          personalAccessTokens: [],
          nextPageToken: "",
        },
      }),
    });
    await runTest();
    vi.unstubAllEnvs();
  });

  test("an empty explicit profile falls back to the environment profile", async () => {
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "dev");
    using _json = jsonMode();

    const result = await runCommand(listCommand, ["--profile", ""], { deps });

    expect(result.success).toBe(true);
    expect(deps.initOperatorClient).toHaveBeenCalledWith(testProfileToken("dev"));
  });

  test("uses the environment profile when --profile is omitted", async () => {
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "dev");
    using _json = jsonMode();

    const result = await runCommand(listCommand, [], { deps });

    expect(result.success).toBe(true);
    expect(deps.initOperatorClient).toHaveBeenCalledWith(testProfileToken("dev"));
  });

  test("prefers an explicit profile over TAILOR_PLATFORM_PROFILE", async () => {
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "dev");
    using _json = jsonMode();

    const result = await runCommand(listCommand, ["--profile", "prod"], { deps });

    expect(result.success).toBe(true);
    expect(deps.initOperatorClient).toHaveBeenCalledWith(testProfileToken("prod"));
  });

  test("renders scopes, usage timestamps, and a never-used token as never", async () => {
    const createdAt = new Date("2026-01-02T03:04:05Z");
    const lastUsedAt = new Date("2026-03-04T05:06:07Z");
    deps.initOperatorClient.mockResolvedValue(
      mockOperatorClient({
        listPersonalAccessTokens: {
          personalAccessTokens: [
            {
              name: "used",
              scopes: [PATScope.PAT_SCOPE_READ, PATScope.PAT_SCOPE_WRITE],
              createdAt: timestampFromDate(createdAt),
              lastUsedAt: timestampFromDate(lastUsedAt),
            },
            {
              name: "unused",
              scopes: [PATScope.PAT_SCOPE_READ],
              createdAt: timestampFromDate(createdAt),
            },
          ],
          nextPageToken: "",
        },
      }),
    );
    const chunks: string[] = [];
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    const result = await runCommand(listCommand, [], { deps });

    expect(result.success).toBe(true);
    const rows = chunks
      .join("")
      .split("\n")
      .filter((line) => line.startsWith("\u2502"))
      .map((line) =>
        line
          .split("\u2502")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    expect(rows).toEqual([
      ["name", "scopes", "createdAt", "lastUsedAt"],
      ["used", "read/write", expect.stringContaining("ago"), expect.stringContaining("ago")],
      ["unused", "read", expect.stringContaining("ago"), "never"],
    ]);
  });

  test("keeps usage timestamps as dates in JSON mode", async () => {
    const createdAt = new Date("2026-01-02T03:04:05Z");
    deps.initOperatorClient.mockResolvedValue(
      mockOperatorClient({
        listPersonalAccessTokens: {
          personalAccessTokens: [
            {
              name: "unused",
              scopes: [PATScope.PAT_SCOPE_READ],
              createdAt: timestampFromDate(createdAt),
            },
          ],
          nextPageToken: "",
        },
      }),
    );
    using _json = jsonMode();
    using logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runCommand(listCommand, [], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual([
      {
        name: "unused",
        scopes: ["read"],
        createdAt: createdAt.toISOString(),
        lastUsedAt: null,
      },
    ]);
  });
});
